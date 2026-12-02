/**
 * `permission_get` 的视图模型（纯函数）。
 *
 * ## 为什么需要它
 *
 * 该工具是「回看某个权限请求当时怎么裁的」的唯一入口，输出是一份有明确语义的详情对象
 * （`permission-get-tool.ts` 的 `runPermissionGetTool`）：
 *
 *   { request: { requestId, toolName, riskLevel, status, decision, scope, reason,
 *                previewAction, createdAt, expiresAt,
 *                execution: { available, rawInput, toolCallId, clientRequestId } } }
 *
 * 它此前落到 `StructuredOutputPreview`：工具名、风险等级、裁决、原因全被摊成扁平键值行，
 * `execution.rawInput` 那层嵌套再被递归铺开——用户要在一屏 JSON 里找「到底批了什么」。
 *
 * 这里把它拆成「谁 / 多危险 / 什么状态 / 怎么裁的 / 原始参数」五段，渲染交给
 * `PermissionDetailPreview`。
 *
 * ## 时间必须走 `formatServerDateTime`
 *
 * `createdAt` / `updatedAt` 是 SQLite 的 `datetime('now')` 文本（UTC、无时区后缀），
 * 直接 `new Date()` 会在东八区整体偏 8 小时。`expiresAt` 是 epoch 毫秒，同一套
 * `ServerTimestampInput` 也认。
 */

import { formatServerDateTime } from '@openAwork/shared';

/** 状态 → 中文 + 语义色调。未收录的值原样展示（不猜）。 */
const STATUS_META: Record<string, { label: string; tone: PermissionStatusTone }> = {
  pending: { label: '等待审批', tone: 'pending' },
  deciding: { label: '正在裁决', tone: 'pending' },
  approved: { label: '已批准', tone: 'approved' },
  denied: { label: '已拒绝', tone: 'denied' },
  expired: { label: '已过期', tone: 'neutral' },
  consumed: { label: '已消费', tone: 'approved' },
};

export type PermissionStatusTone = 'pending' | 'approved' | 'denied' | 'neutral';
export type PermissionRiskTone = 'danger' | 'warning' | 'neutral';

/** 风险等级 → 中文 + 色调（`high` / `medium` / `low` 之外的值原样展示）。 */
const RISK_META: Record<string, { label: string; tone: PermissionRiskTone }> = {
  high: { label: '高风险', tone: 'danger' },
  medium: { label: '中风险', tone: 'warning' },
  low: { label: '低风险', tone: 'neutral' },
};

export interface PermissionDetailField {
  label: string;
  value: string;
  /** 技术标识（requestId / toolCallId / 路径）用等宽字体。 */
  mono?: boolean;
}

export type PermissionDetailView =
  /** 查询成功但没有这条请求（已被清理，或不属于当前用户）。 */
  | { kind: 'not-found' }
  | {
      kind: 'detail';
      toolName: string;
      riskLabel?: string;
      riskTone?: PermissionRiskTone;
      statusLabel: string;
      statusTone: PermissionStatusTone;
      /** 审批原因（模型给出的 action 说明）。 */
      reason?: string;
      /** 其余结构化字段（授权范围 / 裁决 / 时间 / 标识）。 */
      fields: PermissionDetailField[];
      /** 原始工具参数；`available:false` 时为 undefined。 */
      rawInput?: Record<string, unknown>;
      /** 参数不可用的原因（`execution.reason`）。 */
      unavailableReason?: string;
    };

/**
 * 构造视图。返回 null 表示**形状不符**（例如失败信封、或未来换了输出结构），
 * 调用方据此回落到通用字段表——不硬凑一份半空的卡片。
 */
export function buildPermissionDetailView(output: unknown): PermissionDetailView | null {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return null;
  const record = output as Record<string, unknown>;
  if (!('request' in record)) return null;

  const request = record['request'];
  // `{ request: null }` 是「查过了、没有这条」的明确结论，与「解析失败」必须分开。
  if (request === null) return { kind: 'not-found' };
  if (typeof request !== 'object' || Array.isArray(request)) return null;

  const detail = request as Record<string, unknown>;
  const toolName = readString(detail['toolName']);
  const status = readString(detail['status']);
  if (!toolName || !status) return null;

  const statusMeta = STATUS_META[status.toLowerCase()];
  const riskLevel = readString(detail['riskLevel']);
  const riskMeta = riskLevel ? RISK_META[riskLevel.toLowerCase()] : undefined;

  const fields: PermissionDetailField[] = [];
  pushField(fields, '授权范围', readString(detail['scope']));
  pushField(fields, '裁决', readString(detail['decision']));
  pushField(fields, '预览动作', readString(detail['previewAction']));
  pushField(fields, '请求 ID', readString(detail['requestId']), { mono: true });

  const createdAt = formatServerDateTime(readString(detail['createdAt']) ?? '', { fallback: '' });
  const updatedAt = formatServerDateTime(readString(detail['updatedAt']) ?? '', { fallback: '' });
  pushField(fields, '创建时间', createdAt);
  // 审批期间 `updatedAt` 与 `createdAt` 相同，重复一行只是噪声。
  if (updatedAt && updatedAt !== createdAt) pushField(fields, '更新时间', updatedAt);
  pushField(fields, '到期时间', formatExpiresAt(detail['expiresAt']));

  const execution = readExecution(detail['execution']);
  pushField(fields, '工具调用 ID', execution.toolCallId, { mono: true });

  return {
    kind: 'detail',
    toolName,
    statusLabel: statusMeta?.label ?? status,
    statusTone: statusMeta?.tone ?? 'neutral',
    ...(riskMeta ? { riskLabel: riskMeta.label, riskTone: riskMeta.tone } : {}),
    ...(readString(detail['reason']) ? { reason: readString(detail['reason']) } : {}),
    fields,
    ...(execution.rawInput ? { rawInput: execution.rawInput } : {}),
    ...(execution.reason ? { unavailableReason: execution.reason } : {}),
  };
}

/**
 * `execution` 段：网关只在「原始参数保存完好」时给 `available: true`，否则带一句
 * `reason`（未保存 / 格式不完整 / 无法解析）。两者都要能落到界面上——把「参数没存下来」
 * 静默成「没有参数」，用户会以为是自己的审批记录坏了。
 */
function readExecution(value: unknown): {
  rawInput?: Record<string, unknown>;
  reason?: string;
  toolCallId?: string;
} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  if (record['available'] !== true) {
    return { ...(readString(record['reason']) ? { reason: readString(record['reason']) } : {}) };
  }
  const rawInput = record['rawInput'];
  const toolCallId = readString(record['toolCallId']);
  return {
    ...(toolCallId ? { toolCallId } : {}),
    ...(rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? { rawInput: rawInput as Record<string, unknown> }
      : {}),
  };
}

/** `expiresAt` 是 epoch 毫秒（可能为 null）；解析不到就整行不渲染。 */
function formatExpiresAt(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
  return formatServerDateTime(value, { fallback: '' });
}

function pushField(
  fields: PermissionDetailField[],
  label: string,
  value: string | undefined,
  options: { mono?: boolean } = {},
): void {
  if (!value) return;
  fields.push({ label, value, ...(options.mono ? { mono: true } : {}) });
}

function readString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
