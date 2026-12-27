/**
 * Team 执行/评审完成硬契约（submit protocol）。
 *
 * - executor 必须调用 submit_execution_result
 * - reviewer 通过升级后的 submit_review 提交结构化 items
 * - runner / review-aggregator 优先消费 result_json.protocol
 *
 * 兼容模式：
 *   OPENAWORK_TEAM_REQUIRE_SUBMIT_PROTOCOL=soft|hard
 *   soft（默认）：缺 protocol 记 degraded，仍可进 review
 *   hard：缺 protocol → execution-protocol-failure
 */

import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { normalizeComparablePath } from './dispatch-package.js';
export { normalizeExecutionResult } from './execution-result-normalization.js';
export type { NormalizedExecutionResult } from './execution-result-normalization.js';

export const SUBMIT_EXECUTION_RESULT_PROTOCOL = 'submit_execution_result' as const;
export const SUBMIT_REVIEW_REPORT_PROTOCOL = 'submit_review' as const;

export const checklistItemSchema = z.object({
  id: z.string().min(1).max(120),
  status: z.enum(['pass', 'fail', 'blocked']),
  evidence: z.string().min(1).max(2000),
  verificationRefs: z
    .array(
      z.object({
        terminalId: z.string().min(1).max(200).optional(),
        command: z.string().min(1).max(8000).optional(),
        toolCallId: z.string().min(1).max(200).optional(),
        path: z.string().min(1).max(500).optional(),
      }),
    )
    .max(10)
    .optional(),
  verified: z.boolean().optional(),
});
export type ChecklistItem = z.infer<typeof checklistItemSchema>;

export const submitExecutionResultSchema = z
  .object({
    taskId: z.string().min(1).max(200).optional(),
    status: z.enum(['completed', 'blocked', 'failed']).optional(),
    content: z.string().max(4000).optional(),
    summary: z.string().max(4000).optional(),
    checklist: z.array(checklistItemSchema).max(100).optional(),
    changedFiles: z.array(z.string().min(1).max(500)).max(200).default([]),
    verification: z.array(z.string().min(1).max(500)).max(50).default([]),
    blockedReason: z.string().max(2000).optional(),
  })
  .superRefine((value, ctx) => {
    const hasBriefSummary =
      (typeof value.summary === 'string' && value.summary.trim().length > 0) ||
      (typeof value.content === 'string' && value.content.trim().length > 0);
    if (!hasBriefSummary) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '至少提供 summary 或 content 的简要总结',
      });
    }
  });

export type SubmitExecutionResultArgs = z.infer<typeof submitExecutionResultSchema>;
export type SubmitExecutionResultInput = z.input<typeof submitExecutionResultSchema>;

export const reviewItemSchema = z.object({
  id: z.string().min(1).max(120),
  status: z.enum(['pass', 'fail']),
  reason: z.string().max(2000).optional(),
  fileRefs: z.array(z.string().min(1).max(500)).max(50).optional(),
});

export const submitReviewReportSchema = z
  .object({
    taskId: z.string().min(1).max(200).optional(),
    // 兼容旧字段 decision；新字段 verdict 优先
    verdict: z.enum(['pass', 'fail']).optional(),
    decision: z.enum(['pass', 'fail', 'needs_revision']).optional(),
    items: z.array(reviewItemSchema).min(1).max(100).optional(),
    overallReason: z.string().max(2000).optional(),
    title: z.string().min(1).max(200).optional(),
    content: z.string().min(1).max(64000).optional(),
    teamWorkspaceId: z.string().nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const hasStructuredVerdict = Boolean(
      value.verdict || value.decision || (value.items && value.items.length > 0),
    );
    const hasBriefSummary =
      (typeof value.overallReason === 'string' && value.overallReason.trim().length > 0) ||
      (typeof value.content === 'string' && value.content.trim().length > 0);
    if (!hasStructuredVerdict && !hasBriefSummary) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '必须提供 verdict/decision/items，或至少提供 overallReason/content 的简要总结',
      });
    }
  });

export type SubmitReviewReportArgs = z.infer<typeof submitReviewReportSchema>;

export type SubmitProtocolMode = 'soft' | 'hard';

export function resolveSubmitProtocolMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): SubmitProtocolMode {
  const raw = (env['OPENAWORK_TEAM_REQUIRE_SUBMIT_PROTOCOL'] ?? 'soft').trim().toLowerCase();
  return raw === 'hard' ? 'hard' : 'soft';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getResultProtocol(resultJson: unknown): string | null {
  if (!isRecord(resultJson)) return null;
  const protocol = resultJson['protocol'];
  if (typeof protocol !== 'string') return null;
  // 历史数据兼容：协议名曾为 `submit_review_report`（后与工具名对齐改为 `submit_review`）。
  // 消费侧按 `submit_review` 比对，旧值在读取入口统一归一为当前值，避免存量记录
  // 被误判成缺硬契约（soft → degraded / hard → 失败）。
  return protocol === 'submit_review_report' ? SUBMIT_REVIEW_REPORT_PROTOCOL : protocol;
}

export function extractFailedItemIds(resultJson: unknown): string[] {
  if (!isRecord(resultJson)) return [];
  const checklist = resultJson['checklist'];
  const items = resultJson['items'];
  const source = [
    ...(Array.isArray(checklist) ? checklist : []),
    ...(Array.isArray(items) ? items : []),
  ];
  const failed = new Set<string>();
  for (const row of source) {
    if (!isRecord(row)) continue;
    const id = typeof row['id'] === 'string' ? row['id'] : '';
    const status = typeof row['status'] === 'string' ? row['status'] : '';
    if (id && (status === 'fail' || status === 'blocked')) {
      failed.add(id);
    }
  }
  return Array.from(failed);
}

const REVIEW_PASS_PHRASES = [
  /\bpass\b/i,
  /通过/,
  /已通过/,
  /总体通过/,
  /基本通过/,
  /没有问题/,
  /没问题/,
  /没啥问题/,
  /审核通过/,
  /检查通过/,
  /未发现问题/,
  /没有明显问题/,
  /无问题/,
  /无明显问题/,
  /暂无问题/,
  /无异常/,
  /无需修改/,
  /不需要修改/,
  /未发现风险/,
  /暂无风险/,
  /不存在风险/,
  /没有风险/,
  /没风险/,
  /无风险/,
  /未发现漏洞/,
  /不存在漏洞/,
  /没有漏洞/,
  /无安全漏洞/,
  /符合预期/,
  /可接受/,
] as const;

const REVIEW_FAIL_PHRASES = [
  /\bfail\b/i,
  /未通过/,
  /不通过/,
  /失败/,
  /存在问题/,
  /有问题/,
  /问题[：:]/,
  /需要修正/,
  /需修正/,
  /需要修改/,
  /需修改/,
  /需要重试/,
  /阻塞/,
  /风险/,
  /不符合/,
  /不能接受/,
  /缺少/,
  /未覆盖/,
  /没有覆盖/,
  /未满足/,
  /尚未满足/,
  /漏洞/,
  /错误/,
  /缺陷/,
  /request_retry/i,
  /escalate/i,
] as const;

const REVIEW_NEGATED_FAILURE_PHRASES =
  /未发现问题|没有问题|没问题|没啥问题|没有明显问题|无问题|无明显问题|暂无问题|无异常|无需修改|不需要修改|未发现风险|暂无风险|不存在风险|没有风险|没风险|无风险|未发现漏洞|不存在漏洞|没有漏洞|无安全漏洞/g;

export function inferReviewVerdictFromText(text: string): 'pass' | 'fail' | null {
  const normalized = text.trim();
  if (normalized.length === 0) {
    return null;
  }
  const failureCandidate = normalized.replace(REVIEW_NEGATED_FAILURE_PHRASES, '');
  if (REVIEW_FAIL_PHRASES.some((pattern) => pattern.test(failureCandidate))) {
    return 'fail';
  }
  if (REVIEW_PASS_PHRASES.some((pattern) => pattern.test(normalized))) {
    return 'pass';
  }
  return null;
}

/**
 * ownedPaths 校验：changedFiles 必须落在 ownedPaths 内（ownedPaths 为空则跳过）。
 * 返回越界路径列表。
 *
 * 路径归一与写前守卫（executor-write-scope-guard）保持同口径：去掉模型常写的
 * 反引号/引号与目录尾斜杠；`ownedPaths` 为 `.` 视为整个工作区。
 */
function normalizeOwnedPathForScope(raw: string, workspaceRoot?: string | null): string {
  const cleaned = raw
    .trim()
    .replace(/^[`"']+|[`"']+$/g, '')
    .trim();
  let value = cleaned;
  if (workspaceRoot && isAbsolute(value)) {
    const rel = relative(resolve(workspaceRoot), resolve(value));
    if (rel === '') {
      value = '.';
    } else if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      value = rel.split(sep).join('/');
    }
  }
  const normalized = normalizeComparablePath(value);
  if (normalized === '' || normalized === '.' || normalized === './') return '';
  return normalized.replace(/\/+$/, '');
}

export function findOutOfScopePaths(input: {
  changedFiles: string[];
  ownedPaths: string[];
  workspaceRoot?: string | null;
}): string[] {
  if (input.ownedPaths.length === 0) return [];
  const workspaceRoot = input.workspaceRoot ?? null;
  const owned = new Set<string>();
  let allowAll = false;
  for (const raw of input.ownedPaths) {
    const normalized = normalizeOwnedPathForScope(raw, workspaceRoot);
    if (!normalized) {
      allowAll = true;
      continue;
    }
    owned.add(normalized);
  }
  if (allowAll) return [];
  const out: string[] = [];
  for (const file of input.changedFiles) {
    const normalized = normalizeOwnedPathForScope(file, workspaceRoot);
    if (!normalized) continue;
    let ok = false;
    for (const base of owned) {
      if (normalized === base || normalized.startsWith(`${base}/`)) {
        ok = true;
        break;
      }
    }
    if (!ok) out.push(file);
  }
  return out;
}

const REVIEW_ACKNOWLEDGEMENT =
  /^(?:(?:已)?(?:查看|审阅|检查|复核|确认)(?:完成|完毕|过)?|收到|好的?|知悉|明白)[。.!！]?$/;

/**
 * 归一评审结论。
 *
 * fail-closed：没有显式 pass 且无法从总结中识别通过时，一律返回 `fail`
 * （含糊/答非所问的"通过"不得默认放行，避免 reviewer 只回一句「已查看。」就被当成评审通过）。
 *
 * 返回值与 `normalizeReviewOutput` 口径一致：无有效总结 / 无明确通过语义 → 不通过。
 * 兼容 `decision=needs_revision` 历史语义，原样保留。
 */
export function normalizeReviewVerdict(
  args: SubmitReviewReportArgs,
): 'pass' | 'fail' | 'needs_revision' {
  if (args.items && args.items.some((item) => item.status === 'fail')) {
    return 'fail';
  }
  if (args.verdict === 'fail') {
    return 'fail';
  }
  if (args.decision === 'fail' || args.decision === 'needs_revision') {
    return args.decision;
  }
  const summaryText = [args.overallReason, args.content]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n')
    .trim();
  const inferredVerdict = inferReviewVerdictFromText(summaryText);
  if (inferredVerdict === 'fail') {
    return 'fail';
  }
  if (args.verdict === 'pass' || args.decision === 'pass') {
    return 'pass';
  }
  if (inferredVerdict === 'pass') {
    return 'pass';
  }
  // 无总结（或只有非明确结论的占位语）时不得默认通过。
  if (summaryText.length === 0 || REVIEW_ACKNOWLEDGEMENT.test(summaryText)) {
    return 'fail';
  }
  return 'fail';
}
