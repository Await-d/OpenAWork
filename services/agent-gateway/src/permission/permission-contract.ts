import type {
  PendingPermissionRequest,
  PermissionAlwaysGroup,
  PermissionDecision,
  PermissionRequestStatus,
  PermissionRiskLevel,
} from '@openAwork/shared';
import { z } from 'zod';
import {
  streamRequestSchema as permissionResumeRequestSchema,
  type ApprovedPermissionResumePayload,
  type BlockedToolCallResumeEntry,
} from '../routes/stream.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

export type {
  PendingPermissionRequest,
  PermissionDecision,
  PermissionRequestStatus,
  PermissionRiskLevel,
} from '@openAwork/shared';

export const permissionRiskLevelSchema = z.enum(['low', 'medium', 'high']);
export const permissionDecisionSchema = z.enum(['once', 'session', 'permanent', 'reject']);

interface PermissionRequestRowLike {
  always_json?: string | null;
  created_at: string;
  decision: PermissionDecision | null;
  id: string;
  preview_action: string | null;
  /** 待执行内容原文（仅 `run_code` 填）；旧库 / 旧行可能缺省。 */
  code_preview?: string | null;
  reason: string;
  risk_level: PermissionRiskLevel;
  scope: string;
  session_id: string;
  status: PermissionRequestStatus | 'consumed';
  tool_name: string;
}

/**
 * Parse the `always_json` column on `permission_requests`.
 *
 * The column stores the `PermissionRequestContext.always` array built at
 * request time (e.g. `["ls *"]` for `bash ls -la`). When the user approves
 * with decision `session` or `permanent`, those patterns are the broad
 * approval scopes opencode-style ctx.ask uses to suppress re-prompting on
 * subsequent same-category invocations (see
 * `@/temp/opencode/packages/opencode/src/permission/index.ts` ask handler).
 *
 * Returns `[]` when the JSON is missing or malformed. Callers that want a
 * fallback (legacy rows persisted before the column existed) must supply
 * one explicitly — e.g. routes/permissions.ts falls back to the original
 * request scope, while the approval matcher prefers exact/scope-glob over
 * silently widening to "*".
 */
export function parsePermissionAlwaysJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    // 旧格式：裸数组（MCP / 文件类工具，以及本列改为对象格式之前的历史行）。
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (value): value is string => typeof value === 'string' && value.length > 0,
      );
    }
    // 新格式：`{ flat, groups }`（bash 逐段候选）。
    if (parsed !== null && typeof parsed === 'object') {
      const flat: unknown = Reflect.get(parsed, 'flat');
      if (Array.isArray(flat)) {
        return flat.filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        );
      }
    }
  } catch (error) {
    // 预期错误：JSON 字符串格式不合法时，记录警告但继续返回空数组（兼容历史数据）。
    // 这是有意的防御性编程，不应作为异常中断。
    logPermissionJsonParseFailure('always', raw, error);
  }
  return [];
}

/**
 * 解析 `always_json` 里的**逐段分组**（仅 bash 类工具有）。
 *
 * 旧格式（裸数组）与无分组的新行一律返回 `[]`：调用方据此回退到扁平 `always`，
 * 行为与改动前完全一致。
 */
export function parsePermissionAlwaysGroups(raw: string | null): PermissionAlwaysGroup[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const groups: unknown = Reflect.get(parsed, 'groups');
    if (!Array.isArray(groups)) return [];
    return groups.filter(isPermissionAlwaysGroup).map((group) => ({
      statement: group.statement,
      partial: group.partial,
      base: group.base,
    }));
  } catch (error) {
    logPermissionJsonParseFailure('always_groups', raw, error);
    return [];
  }
}

function isPermissionAlwaysGroup(value: unknown): value is PermissionAlwaysGroup {
  if (value === null || typeof value !== 'object') return false;
  const statement: unknown = Reflect.get(value, 'statement');
  const partial: unknown = Reflect.get(value, 'partial');
  const base: unknown = Reflect.get(value, 'base');
  return (
    typeof statement === 'string' &&
    statement.length > 0 &&
    typeof partial === 'string' &&
    partial.length > 0 &&
    typeof base === 'string' &&
    base.length > 0
  );
}

/**
 * 编码 `always_json` 的列值。
 *
 * - 无分组信息（MCP / 文件类工具）→ 保持**裸数组**（旧格式），零行为变化；
 * - 有分组信息（bash 逐段）→ `{ flat, groups }`，旧读侧（`parsePermissionAlwaysJson`）
 *   取 `flat` 仍然正常工作，新读侧额外拿到分组。
 *
 * 这样加分组不需要新增列，也不需要数据迁移。
 */
export function encodePermissionAlwaysPayload(input: {
  always: string[];
  alwaysGroups?: PermissionAlwaysGroup[];
}): string | null {
  const hasGroups = Boolean(input.alwaysGroups && input.alwaysGroups.length > 0);
  // 多语句命令的扁平 `always` 恒为空（`buildBashApprovalPatterns` 只给单语句下发），
  // 候选全在 `alwaysGroups` 里。若在这里按 `always.length === 0` 直接返回 null，
  // 分组会被一起丢掉：待审批列表 / 会话重放从 `always_json` 重建请求时就只剩
  // 「仅本次指令」一档，弹窗还会误报「多条语句 / 管道未能拆出可授权片段」。
  if (input.always.length === 0 && !hasGroups) return null;
  if (!hasGroups) {
    return JSON.stringify(input.always);
  }
  return JSON.stringify({ flat: input.always, groups: input.alwaysGroups });
}

export function resolvePermissionRequestTimeoutMs(): number | undefined {
  const raw = process.env['OPENAWORK_PERMISSION_REQUEST_TIMEOUT_MS'];
  if (!raw) {
    return undefined;
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }

  return Math.floor(parsed);
}

export function mapPermissionRequestRow(
  row: PermissionRequestRowLike,
): PendingPermissionRequest | null {
  if (
    row.status !== 'pending' &&
    row.status !== 'deciding' &&
    row.status !== 'approved' &&
    row.status !== 'rejected'
  ) {
    return null;
  }

  const alwaysPatterns = parsePermissionAlwaysJson(row.always_json ?? null);
  const alwaysGroups = parsePermissionAlwaysGroups(row.always_json ?? null);

  return {
    requestId: row.id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    scope: row.scope,
    reason: row.reason,
    riskLevel: row.risk_level,
    previewAction: row.preview_action ?? undefined,
    ...(row.code_preview ? { codePreview: row.code_preview } : {}),
    ...(alwaysPatterns.length > 0 ? { always: alwaysPatterns } : {}),
    ...(alwaysGroups.length > 0 ? { alwaysGroups } : {}),
    status: row.status,
    decision: row.decision ?? undefined,
    createdAt: row.created_at,
  };
}

function parseBlockedToolCalls(value: unknown): BlockedToolCallResumeEntry[] {
  if (!Array.isArray(value)) return [];
  const calls: BlockedToolCallResumeEntry[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const toolCallId = typeof record['toolCallId'] === 'string' ? record['toolCallId'] : null;
    const toolName = typeof record['toolName'] === 'string' ? record['toolName'] : null;
    const rawInput =
      record['rawInput'] && typeof record['rawInput'] === 'object'
        ? (record['rawInput'] as Record<string, unknown>)
        : null;
    if (!toolCallId || !toolName || !rawInput) continue;
    calls.push({ toolCallId, toolName, rawInput });
  }
  return calls;
}

export function parseApprovedPermissionResumePayload(
  payloadJson: string | null,
): Omit<ApprovedPermissionResumePayload, 'toolName'> | null {
  if (!payloadJson) {
    return null;
  }

  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    const clientRequestId =
      typeof parsed['clientRequestId'] === 'string' ? parsed['clientRequestId'] : null;
    const toolCallId = typeof parsed['toolCallId'] === 'string' ? parsed['toolCallId'] : null;
    const nextRound = typeof parsed['nextRound'] === 'number' ? parsed['nextRound'] : null;
    const rawInput =
      parsed['rawInput'] && typeof parsed['rawInput'] === 'object'
        ? (parsed['rawInput'] as Record<string, unknown>)
        : null;
    const requestDataCandidate =
      parsed['requestData'] && typeof parsed['requestData'] === 'object'
        ? (parsed['requestData'] as Record<string, unknown>)
        : null;

    if (
      !clientRequestId ||
      !toolCallId ||
      nextRound === null ||
      !rawInput ||
      !requestDataCandidate
    ) {
      return null;
    }

    const requestData = permissionResumeRequestSchema.parse(requestDataCandidate);
    const observabilityCandidate =
      parsed['observability'] && typeof parsed['observability'] === 'object'
        ? (parsed['observability'] as Record<string, unknown>)
        : null;
    const blockedToolCalls = parseBlockedToolCalls(parsed['blockedToolCalls']);

    return {
      clientRequestId,
      nextRound,
      requestData,
      toolCallId,
      rawInput,
      ...(blockedToolCalls.length > 0 ? { blockedToolCalls } : {}),
      ...(observabilityCandidate
        ? {
            observability: {
              presentedToolName:
                typeof observabilityCandidate['presentedToolName'] === 'string'
                  ? observabilityCandidate['presentedToolName']
                  : 'unknown',
              canonicalToolName:
                typeof observabilityCandidate['canonicalToolName'] === 'string'
                  ? observabilityCandidate['canonicalToolName']
                  : 'unknown',
              adapterVersion:
                typeof observabilityCandidate['adapterVersion'] === 'string'
                  ? observabilityCandidate['adapterVersion']
                  : '1.0.0',
            },
          }
        : {}),
    };
  } catch (error) {
    // JSON 或恢复请求 schema 不合法时，不恢复执行。
    logPermissionJsonParseFailure('resume', payloadJson, error);
    return null;
  }
}

export function parsePermissionRequestClientRequestId(payloadJson: string | null): string | null {
  if (!payloadJson) {
    return null;
  }

  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    return typeof parsed['clientRequestId'] === 'string' ? parsed['clientRequestId'] : null;
  } catch (error) {
    // 预期错误：payload JSON 格式不合法，返回 null 继续流程。
    logPermissionJsonParseFailure('client-request-id', payloadJson, error);
    return null;
  }
}

// 解析器异常可能回显凭据或用户正文，仅记录固定分类和长度。
function logPermissionJsonParseFailure(
  operation: 'always' | 'always_groups' | 'resume' | 'client-request-id',
  rawJson: string,
  error: unknown,
): void {
  logGatewayWarn('[permission-contract] invalid permission JSON', {
    operation,
    rawLength: rawJson.length,
    errorType:
      error instanceof SyntaxError
        ? 'syntax'
        : error instanceof z.ZodError
          ? 'schema'
          : 'invalid-value',
  });
}
