import type { InteractionRecord, PermissionAlwaysGroup, RunEvent } from '@openAwork/shared';
import {
  parsePermissionAlwaysGroups,
  parsePermissionAlwaysJson,
  type PermissionDecision,
  type PermissionRequestStatus,
  type PermissionRiskLevel,
} from '../permission/permission-contract.js';
import { sqliteAll } from '../infra/db.js';

interface PermissionRequestEventRow {
  id: string;
  session_id: string;
  tool_name: string;
  scope: string;
  reason: string;
  risk_level: PermissionRiskLevel;
  preview_action: string | null;
  /** 待执行内容原文（仅 `run_code` 填）；旧库 / 旧行可能为 null。 */
  code_preview: string | null;
  always_json: string | null;
  status: PermissionRequestStatus | 'consumed';
  decision: PermissionDecision | null;
  created_at: string;
  updated_at: string;
}

export function createPermissionAskedEvent(input: {
  always?: string[];
  /** 逐段分组（仅 bash 类工具有）：供弹窗按语句分别展示「同子命令 / 同类指令」。 */
  alwaysGroups?: PermissionAlwaysGroup[];
  occurredAt?: number;
  previewAction?: string;
  /** 待执行内容的原文预览（仅 `run_code` / PTC）：弹窗据此渲染代码块。 */
  codePreview?: string;
  reason: string;
  requestId: string;
  riskLevel: PermissionRiskLevel;
  scope: string;
  toolName: string;
}): Extract<RunEvent, { type: 'permission_asked' }> {
  return {
    type: 'permission_asked',
    requestId: input.requestId,
    toolName: input.toolName,
    scope: input.scope,
    reason: input.reason,
    riskLevel: input.riskLevel,
    ...(input.previewAction ? { previewAction: input.previewAction } : {}),
    ...(input.codePreview ? { codePreview: input.codePreview } : {}),
    ...(input.always && input.always.length > 0 ? { always: input.always } : {}),
    ...(input.alwaysGroups && input.alwaysGroups.length > 0
      ? { alwaysGroups: input.alwaysGroups }
      : {}),
    eventId: `permission:${input.requestId}:asked`,
    runId: `permission:${input.requestId}`,
    occurredAt: input.occurredAt ?? Date.now(),
  };
}

export function createPermissionRepliedEvent(input: {
  decision: PermissionDecision;
  feedback?: string;
  occurredAt?: number;
  requestId: string;
}): Extract<RunEvent, { type: 'permission_replied' }> {
  return {
    type: 'permission_replied',
    requestId: input.requestId,
    decision: input.decision,
    ...(input.feedback ? { feedback: input.feedback } : {}),
    eventId: `permission:${input.requestId}:replied`,
    runId: `permission:${input.requestId}`,
    occurredAt: input.occurredAt ?? Date.now(),
  };
}

export function createPermissionInteractionRecord(input: {
  channel?: InteractionRecord['channel'];
  decision?: 'approved' | 'rejected';
  feedback?: string;
  interactionId: string;
  requestId: string;
  runId?: string;
  status: InteractionRecord['status'];
  toolCallRef?: string;
  toolName: string;
  reason: string;
  riskLevel: PermissionRiskLevel;
  scope: string;
  previewAction?: string;
  /** 待执行内容的原文预览（仅 `run_code` / PTC）。 */
  codePreview?: string;
}): InteractionRecord {
  return {
    interactionId: input.interactionId,
    runId: input.runId ?? `permission:${input.requestId}`,
    type: 'permission',
    ...(input.toolCallRef ? { toolCallRef: input.toolCallRef } : {}),
    channel: input.channel ?? 'api',
    payload: {
      toolName: input.toolName,
      scope: input.scope,
      reason: input.reason,
      riskLevel: input.riskLevel,
      ...(input.previewAction ? { previewAction: input.previewAction } : {}),
      ...(input.codePreview ? { codePreview: input.codePreview } : {}),
    },
    ...(input.feedback ? { feedback: input.feedback } : {}),
    ...(input.decision ? { decision: input.decision } : {}),
    status: input.status,
  };
}

export function listSessionPermissionRunEvents(sessionId: string): RunEvent[] {
  const rows = sqliteAll<PermissionRequestEventRow>(
    `SELECT id, session_id, tool_name, scope, reason, risk_level, preview_action, code_preview, always_json, status, decision, created_at, updated_at
     FROM permission_requests
     WHERE session_id = ?
     ORDER BY created_at ASC`,
    [sessionId],
  );

  return rows.flatMap((row) => {
    const alwaysPatterns = parsePermissionAlwaysJson(row.always_json);
    // 逐段分组必须跟着重放一起下发：历史会话重开时弹窗要重建三档，
    // 少了分组就退回扇平推导，多语句命令会退化成只能按完整命令授权。
    const alwaysGroups = parsePermissionAlwaysGroups(row.always_json);
    const events: RunEvent[] = [
      createPermissionAskedEvent({
        requestId: row.id,
        toolName: row.tool_name,
        scope: row.scope,
        reason: row.reason,
        riskLevel: row.risk_level,
        previewAction: row.preview_action ?? undefined,
        ...(row.code_preview ? { codePreview: row.code_preview } : {}),
        ...(alwaysPatterns.length > 0 ? { always: alwaysPatterns } : {}),
        ...(alwaysGroups.length > 0 ? { alwaysGroups } : {}),
        occurredAt: normalizeTimestamp(row.created_at),
      }),
    ];

    if (row.status !== 'pending' && row.decision) {
      events.push(
        createPermissionRepliedEvent({
          requestId: row.id,
          decision: row.decision,
          occurredAt: normalizeTimestamp(row.updated_at),
        }),
      );
    }

    return events;
  });
}

function normalizeTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Date.now() : parsed;
}
