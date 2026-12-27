import { sqliteAll, sqliteGet, sqliteRun } from '../../infra/db.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../../infra/sqlite-batch.js';
import type { ResolvedAuxiliaryLlmConfig } from '../../provider/auxiliary-llm-config.js';
import { cleanUserFacingTaskTitle } from '@openAwork/shared';
import { appendSessionMessageV2 } from '../../message/message-v2-adapter.js';
import {
  buildAuxiliaryTeamInstructionPrefix,
  prependAuxiliaryTeamInstructionPrefix,
} from '../../team/team-auxiliary-instruction-stack.js';
import {
  createIndependentReviewPackage,
  extractComparablePathsFromText,
  normalizeComparablePath,
} from '../capability/dispatch-package.js';
import {
  getTeamWorkspaceDefaultRoster,
  resolveSessionMemberSlots,
} from '../../team/team-default-roster-store.js';
import { getTeamConstitution } from '../../team/team-constitution-store.js';
import { recordTeamRuntimeIncident } from '../../team/team-runtime-diagnostics-store.js';
import {
  autoDismissFailedHandoffs,
  computeAutoRetryAvailableAtMs,
  completeRunningHandoffById,
  createHandoff,
  failRunningHandoffById,
  getHandoffById,
  mergeReviewDispositionIntoPayload,
  retryRunningHandoffById,
} from '../store/handoff-store.js';
import type { HandoffRecord } from '../store/handoff-store.js';
import { submitInboundMessage } from '../store/inbound-store.js';
import { setSubstate } from '../store/substate-store.js';
import { publishHandoffEvent } from '../bus/team-events-bus.js';
import {
  checkAllChildrenCompleted,
  determineFailureDisposition,
  runReviewAggregation,
} from '../workflow/review-aggregator.js';
import type { ReviewReport } from '../workflow/review-aggregator.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { executionVerificationCoverage } from '../capability/execution-verification.js';

const inFlightPm2QualityReviews = new Set<string>();
export const QUALITY_REVIEW_RETRY_INTERVAL_MS = 30 * 1000;

/**
 * 计算两组 ISSUE 列表的重叠率。
 * 使用简单的子串包含匹配：如果当前 ISSUE 的关键内容在上一轮中出现过，视为重叠。
 * 返回 0-1 之间的比率。
 */
function computeIssueOverlap(current: string[], previous: string[]): number {
  if (current.length === 0 || previous.length === 0) {
    return 0;
  }
  let overlapCount = 0;
  for (const cur of current) {
    const curNormalized = cur.trim().toLowerCase().slice(0, 100);
    if (!curNormalized) continue;
    for (const prev of previous) {
      const prevNormalized = prev.trim().toLowerCase().slice(0, 100);
      if (!prevNormalized) continue;
      // 双向子串匹配：当前包含上一轮，或上一轮包含当前
      if (curNormalized.includes(prevNormalized) || prevNormalized.includes(curNormalized)) {
        overlapCount++;
        break;
      }
    }
  }
  return overlapCount / current.length;
}

/**
 * 稳定性检查：对比当前审查结果与上一轮，判断是否为"稳定失败"。
 * 连续两轮输出相同/相似的 ISSUE（重叠率 >= 70%）时返回 true，
 * 表示 executor 无法自动修正，应直接升级给用户。
 */
function checkStabilityEscalation(
  report: {
    specIssues: string[];
    qualityIssues: string[];
    specReviewPassed: boolean;
    qualityReviewPassed: boolean;
  },
  previousReviewIssuesJson: string | null | undefined,
): boolean {
  const previous = parseJsonObject(previousReviewIssuesJson);
  if (!previous) return false;

  // 优先：failedItems 集合 Jaccard 相似度（结构化路径）
  const prevFailed = Array.isArray(previous['failedItems'])
    ? (previous['failedItems'] as unknown[]).filter(
        (item): item is string => typeof item === 'string',
      )
    : [];
  const currentFailed = report.qualityIssues
    .flatMap((issue) => {
      const match = issue.match(/结构化 checklist 未通过：(.+)$/);
      if (!match?.[1]) return [] as string[];
      return match[1]
        .split(/[；;]/)
        .map((part) => part.trim())
        .filter(Boolean);
    })
    .filter((item, index, arr) => arr.indexOf(item) === index);
  if (prevFailed.length > 0 && currentFailed.length > 0) {
    const prevSet = new Set(prevFailed);
    const curSet = new Set(currentFailed);
    let inter = 0;
    for (const id of curSet) {
      if (prevSet.has(id)) inter += 1;
    }
    const union = new Set([...prevSet, ...curSet]).size;
    if (union > 0 && inter / union >= 0.7) {
      return true;
    }
  }

  const prevSpecIssues = Array.isArray(previous['specIssues'])
    ? (previous['specIssues'] as string[])
    : [];
  const prevQualityIssues = Array.isArray(previous['qualityIssues'])
    ? (previous['qualityIssues'] as string[])
    : [];
  const specSim = computeIssueOverlap(report.specIssues, prevSpecIssues);
  const qualitySim = computeIssueOverlap(report.qualityIssues, prevQualityIssues);
  return (
    (!report.specReviewPassed && specSim >= 0.7) ||
    (!report.qualityReviewPassed && qualitySim >= 0.7)
  );
}

interface Pm2HandoffRow {
  id: string;
  payload_json: string;
  result_json: string | null;
  retry_count: number;
  state: string;
  to_session_id: string | null;
  user_id: string;
  client_request_id: string | null;
}

interface Pm2ResultJson {
  qualityReviewLastAttemptAt?: number;
  qualityReviewLastError?: string | null;
  qualityReviewPending?: boolean;
}

interface RedispatchOwnershipGuardResult {
  eligible: boolean;
  reason?: string;
}

export interface Pm2QualityReviewCandidate {
  handoffId: string;
  lastError: string | null;
  lastAttemptAtMs: number | null;
  nextAttemptAtMs: number | null;
  readyNow: boolean;
  sessionId: string | null;
  userId: string;
}

export interface ReconcilePm2QualityReviewResult {
  status: 'completed' | 'failed' | 'noop' | 'reclaimed' | 'retryable-error';
}

export function shouldAttemptPm2QualityReview(
  resultJson: string | null | undefined,
  nowMs: number,
): boolean {
  const parsed = parsePm2ResultJson(resultJson);
  if (!parsed?.qualityReviewPending) {
    return false;
  }
  const lastAttemptAt = parsed.qualityReviewLastAttemptAt;
  if (typeof lastAttemptAt !== 'number') {
    return true;
  }
  return nowMs - lastAttemptAt >= QUALITY_REVIEW_RETRY_INTERVAL_MS;
}

export function listPm2HandoffsReadyForQualityReview(
  input: {
    nowMs?: number;
    sessionIds?: string[];
    userId?: string;
  } = {},
): Pm2QualityReviewCandidate[] {
  return listPm2HandoffsPendingQualityReview(input).filter((row) => row.readyNow);
}

export function listPm2HandoffsPendingQualityReview(
  input: {
    nowMs?: number;
    sessionIds?: string[];
    userId?: string;
  } = {},
): Pm2QualityReviewCandidate[] {
  const nowMs = input.nowMs ?? Date.now();
  const conditions = [`state = 'running'`, `to_role_layer = 'pm2'`];
  const params: Array<number | string> = [];

  if (input.userId) {
    conditions.push('user_id = ?');
    params.push(input.userId);
  }

  if (input.sessionIds && input.sessionIds.length > 0) {
    const rowsById = new Map<
      string,
      {
        id: string;
        result_json: string | null;
        to_session_id: string | null;
        user_id: string;
      }
    >();
    for (const batchSessionIds of chunkSqliteBindValues(
      input.sessionIds,
      params.length,
      undefined,
      2,
    )) {
      const placeholders = buildSqlitePlaceholders(batchSessionIds.length, ', ');
      const rows = sqliteAll<{
        id: string;
        result_json: string | null;
        to_session_id: string | null;
        user_id: string;
      }>(
        `SELECT id, result_json, to_session_id, user_id
           FROM handoff_records
          WHERE ${[
            ...conditions,
            `(from_session_id IN (${placeholders}) OR to_session_id IN (${placeholders}))`,
          ].join(' AND ')}`,
        [...params, ...batchSessionIds, ...batchSessionIds],
      );
      for (const row of rows) {
        if (!rowsById.has(row.id)) {
          rowsById.set(row.id, row);
        }
      }
    }

    return Array.from(rowsById.values())
      .map((row) => {
        const parsed = parsePm2ResultJson(row.result_json);
        const lastAttemptAtMs =
          typeof parsed?.qualityReviewLastAttemptAt === 'number'
            ? parsed.qualityReviewLastAttemptAt
            : null;
        const readyNow = shouldAttemptPm2QualityReview(row.result_json, nowMs);
        const nextAttemptAtMs =
          readyNow || lastAttemptAtMs === null
            ? null
            : lastAttemptAtMs + QUALITY_REVIEW_RETRY_INTERVAL_MS;
        return {
          handoffId: row.id,
          lastError: parsed?.qualityReviewLastError ?? null,
          lastAttemptAtMs,
          nextAttemptAtMs,
          readyNow,
          sessionId: row.to_session_id,
          userId: row.user_id,
        };
      })
      .filter((row) => checkAllChildrenCompleted(row.handoffId).allDone)
      .sort(
        (left, right) =>
          (left.lastAttemptAtMs ?? 0) - (right.lastAttemptAtMs ?? 0) ||
          left.handoffId.localeCompare(right.handoffId),
      );
  }

  const rows = sqliteAll<{
    id: string;
    result_json: string | null;
    to_session_id: string | null;
    user_id: string;
  }>(
    `SELECT id, result_json, to_session_id, user_id
       FROM handoff_records
      WHERE ${conditions.join(' AND ')}`,
    params,
  );

  return rows
    .map((row) => {
      const parsed = parsePm2ResultJson(row.result_json);
      const lastAttemptAtMs =
        typeof parsed?.qualityReviewLastAttemptAt === 'number'
          ? parsed.qualityReviewLastAttemptAt
          : null;
      const readyNow = shouldAttemptPm2QualityReview(row.result_json, nowMs);
      const nextAttemptAtMs =
        readyNow || lastAttemptAtMs === null
          ? null
          : lastAttemptAtMs + QUALITY_REVIEW_RETRY_INTERVAL_MS;
      return {
        handoffId: row.id,
        lastAttemptAtMs,
        lastError: parsed?.qualityReviewLastError ?? null,
        nextAttemptAtMs,
        readyNow,
        sessionId: row.to_session_id,
        userId: row.user_id,
      };
    })
    .filter((row) => checkAllChildrenCompleted(row.handoffId).allDone)
    .map((row) => ({
      handoffId: row.handoffId,
      lastAttemptAtMs: row.lastAttemptAtMs,
      lastError: row.lastError,
      nextAttemptAtMs: row.nextAttemptAtMs,
      readyNow: row.readyNow,
      sessionId: row.sessionId,
      userId: row.userId,
    }));
}

export function markPm2QualityReviewAttempt(handoffId: string, nowMs = Date.now()): void {
  mergePm2ResultJson(handoffId, {
    qualityReviewLastAttemptAt: nowMs,
    qualityReviewLastError: null,
    qualityReviewPending: true,
  });
}

export function markPm2QualityReviewRetryableFailure(
  handoffId: string,
  errorMessage: string,
  nowMs = Date.now(),
): void {
  mergePm2ResultJson(handoffId, {
    qualityReviewLastAttemptAt: nowMs,
    qualityReviewLastError: errorMessage,
    qualityReviewPending: true,
  });
}

function collectChildTaskScopePaths(children: readonly (HandoffRecord | undefined)[]): Set<string> {
  const values = new Set<string>();
  for (const child of children) {
    if (!child) {
      continue;
    }
    const payload =
      typeof child.payload === 'object' && child.payload !== null && !Array.isArray(child.payload)
        ? (child.payload as Record<string, unknown>)
        : null;
    const resultJson =
      typeof child.resultJson === 'object' &&
      child.resultJson !== null &&
      !Array.isArray(child.resultJson)
        ? (child.resultJson as Record<string, unknown>)
        : null;
    const explicitOwnedPaths = Array.isArray(payload?.['ownedPaths'])
      ? payload['ownedPaths']
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
          .map((value) => normalizeComparablePath(value))
      : [];
    for (const path of explicitOwnedPaths) {
      values.add(path);
    }
    if (explicitOwnedPaths.length > 0) {
      continue;
    }

    const goal = typeof payload?.['goal'] === 'string' ? payload['goal'] : '';
    const taskTitle = typeof resultJson?.['taskTitle'] === 'string' ? resultJson['taskTitle'] : '';
    for (const text of [goal, taskTitle]) {
      for (const path of extractComparablePathsFromText(text)) {
        values.add(path);
      }
    }
  }
  return values;
}

/**
 * 自动回收只允许处理当前 PM2 这轮 handoff 子树显式覆盖的任务文件。
 *
 * 现有 runtime 没有“全局并发写文件归因”索引，所以这里采用保守守卫：
 * 只有当评审问题提到的文件路径能和当前子任务 scope 对上时，才允许
 * 自动回收（redispatch / return-to-c）。若问题只命中外部文件范围，则停止
 * 自动修正，改为人工介入。
 *
 * 这是 fail-safe 而非完美因果分析：
 * - 没有具体文件路径 → 不拦截（避免误伤正常自动回收）
 * - 同时提到 in-scope 与 out-of-scope 文件 → 不拦截（视为共享边界的模糊案例）
 * - 只提到 out-of-scope 文件 → 拦截，防止 PM2 去修别人链路里的问题
 */
function assessAutoRemediationOwnershipScope(input: {
  children: readonly ReturnType<typeof getHandoffById>[];
  report: ReviewReport;
}): RedispatchOwnershipGuardResult {
  if (input.report.overallVerdict === 'pass') {
    return { eligible: true };
  }

  const scopedPaths = collectChildTaskScopePaths(input.children);
  if (scopedPaths.size === 0) {
    return { eligible: true };
  }

  const mentionedPaths = Array.from(
    new Set(
      [...input.report.specIssues, ...input.report.qualityIssues].flatMap((issue) =>
        extractComparablePathsFromText(issue),
      ),
    ),
  );
  if (mentionedPaths.length === 0) {
    return { eligible: true };
  }

  const inScope = mentionedPaths.filter((path) => scopedPaths.has(path));
  const outOfScope = mentionedPaths.filter((path) => !scopedPaths.has(path));
  if (outOfScope.length === 0 || inScope.length > 0) {
    return { eligible: true };
  }

  return {
    eligible: false,
    reason: `质量评审命中了当前 PM2 派发范围外的文件（${outOfScope
      .slice(0, 3)
      .join('、')}），已停止自动修正，需人工确认是否属于其它角色或并发修改导致。`,
  };
}

/**
 * 独立评审兜底：若 PM2 已追踪的已完成子任务里完全没有 reviewer，自动补派一个
 * reviewer handoff 并挂入 dispatchedHandoffIds，等它完成后再进入 PM2 质量评审。
 * 覆盖「PM2 LLM 直接用 dispatch_package 工具派发」以及历史上未走 pm2-runner 的链路。
 */
function ensureIndependentReviewerForCompletedChildren(input: {
  pm2HandoffId: string;
  pm2SessionId: string;
  userId: string;
  payload: Record<string, unknown>;
  resultJson: Record<string, unknown>;
  children: readonly HandoffRecord[];
}): boolean {
  if (input.children.length === 0) return false;
  if (input.resultJson['independentReviewRequired'] !== true) return false;
  if (input.children.some((child) => child.toRoleLayer === 'reviewer')) return false;
  if (!input.children.every((child) => child.state === 'completed')) return false;

  const teamWorkspaceId =
    typeof input.payload['teamWorkspaceId'] === 'string' ? input.payload['teamWorkspaceId'] : null;
  const assignedMemberRoster =
    resolveSessionMemberSlots(input.pm2SessionId) ??
    (teamWorkspaceId
      ? getTeamWorkspaceDefaultRoster({
          userId: input.userId,
          teamWorkspaceId,
        })?.memberSlots
      : undefined);
  const payloadResultJson = isRecord(input.payload['resultJson'])
    ? input.payload['resultJson']
    : {};
  const artifactRefs = {
    ...(typeof payloadResultJson['specArtifactId'] === 'string'
      ? { specId: payloadResultJson['specArtifactId'] }
      : {}),
    ...(typeof payloadResultJson['planArtifactId'] === 'string'
      ? { planId: payloadResultJson['planArtifactId'] }
      : {}),
    ...(typeof payloadResultJson['tasksArtifactId'] === 'string'
      ? { tasksId: payloadResultJson['tasksArtifactId'] }
      : {}),
  };
  const taskSummaries = input.children.map((child) => {
    const childPayload = isRecord(child.payload) ? child.payload : {};
    const markers = isRecord(childPayload['taskMarkers']) ? childPayload['taskMarkers'] : {};
    return {
      taskId:
        typeof markers['taskId'] === 'string' && markers['taskId'].trim().length > 0
          ? markers['taskId']
          : child.id.slice(0, 8),
      goal:
        typeof childPayload['goal'] === 'string' && childPayload['goal'].trim().length > 0
          ? childPayload['goal']
          : '评审交付任务',
    };
  });
  const instructionContext =
    (typeof input.payload['rewrittenIntent'] === 'string'
      ? input.payload['rewrittenIntent']
      : typeof input.payload['sourceIntent'] === 'string'
        ? input.payload['sourceIntent']
        : '') || '已完成任务链交付';
  const reviewPackage = createIndependentReviewPackage({
    tasks: taskSummaries,
    artifactRefs,
    context: instructionContext,
    ...(assignedMemberRoster ? { assignedMemberRoster } : {}),
  });
  const reviewHandoff = createHandoff({
    userId: input.userId,
    fromSessionId: input.pm2SessionId,
    fromRoleLayer: 'pm2',
    toRoleLayer: 'reviewer',
    payload: {
      ...reviewPackage,
      dependencyHandoffIds: input.children.map((child) => child.id),
    },
  });
  const nextResult: Record<string, unknown> = {
    ...input.resultJson,
    dispatchedHandoffIds: [
      ...(Array.isArray(input.resultJson['dispatchedHandoffIds'])
        ? input.resultJson['dispatchedHandoffIds'].filter(
            (value): value is string => typeof value === 'string',
          )
        : []),
      reviewHandoff.id,
    ],
    dispatchedCount: 0,
    qualityReviewPending: true,
    independentReviewRequired: false,
  };
  const nextDispatched = nextResult['dispatchedHandoffIds'] as string[];
  nextResult['dispatchedCount'] = nextDispatched.length;
  nextResult['packageCount'] = Math.max(
    typeof nextResult['packageCount'] === 'number' ? nextResult['packageCount'] : 0,
    nextDispatched.length,
  );
  sqliteRun(
    `UPDATE handoff_records
        SET result_json = ?, updated_at = datetime('now')
      WHERE id = ? AND state = 'running'`,
    [JSON.stringify(nextResult), input.pm2HandoffId],
  );
  publishHandoffEvent({ type: 'handoff.created', record: reviewHandoff });
  return true;
}

export async function reconcilePm2QualityReview(input: {
  force?: boolean;
  nowMs?: number;
  pm2HandoffId: string;
  userId: string;
}): Promise<ReconcilePm2QualityReviewResult> {
  if (inFlightPm2QualityReviews.has(input.pm2HandoffId)) {
    return { status: 'noop' };
  }
  inFlightPm2QualityReviews.add(input.pm2HandoffId);
  try {
    const row = sqliteGet<Pm2HandoffRow>(
      `SELECT id, payload_json, result_json, retry_count, state, to_session_id, user_id, client_request_id
         FROM handoff_records
        WHERE id = ? AND user_id = ?
        LIMIT 1`,
      [input.pm2HandoffId, input.userId],
    );
    if (!row || row.state !== 'running' || !row.to_session_id) {
      return { status: 'noop' };
    }

    const nowMs = input.nowMs ?? Date.now();
    // 即使没有 qualityReviewPending 标记（PM2 runner 可能在设置它之前就崩溃了），
    // 也检查子任务是否全部完成。如果全部终态，直接触发 quality review，
    // 避免 PM2 永远卡在 running 状态。
    if (!input.force && !shouldAttemptPm2QualityReview(row.result_json, nowMs)) {
      // 检查 PM2 是否已退回 PM1（result_json 中无 dispatchedHandoffIds 且
      // qualityReviewPending=false）——这种情况不应触发质量评审。
      // PM2 runner 在退回 PM1 时设置了 qualityReviewPending: false，
      // 且没有创建任何子 handoff，所以 result_json 中没有 dispatchedHandoffIds。
      let parsedResult: Record<string, unknown> | null = null;
      try {
        parsedResult = row.result_json
          ? (JSON.parse(row.result_json) as Record<string, unknown>)
          : null;
      } catch {
        /* ignore */
      }
      const dispatchedHandoffIds = parsedResult?.['dispatchedHandoffIds'];
      const hasDispatched = Array.isArray(dispatchedHandoffIds) && dispatchedHandoffIds.length > 0;
      if (!hasDispatched) {
        // PM2 没有派发任何子任务——可能是退回 PM1 的路径，
        // 或者 PM2 runner 还没执行到派发步骤。跳过质量评审。
        return { status: 'noop' };
      }

      // 二次检查：子任务是否全部完成
      const quickCheck = checkAllChildrenCompleted(row.id);
      if (!quickCheck.allDone) {
        return { status: 'noop' };
      }
      // 子任务全部完成但没有 qualityReviewPending 标记 → 降级触发
    }

    const { allDone, children } = checkAllChildrenCompleted(row.id);
    if (!allDone) {
      return { status: 'noop' };
    }
    // 没有子任务（PM2 退回了 PM1，没有派发 executor/reviewer）→ 不触发质量评审
    if (children.length === 0) {
      return { status: 'noop' };
    }

    // 独立评审兜底：所有执行子任务都已完成但本轮尚无 reviewer 子任务时，先补派 reviewer，
    // 并在写回 dispatchedHandoffIds 后等待它完成；下次触发再进入 PM2 质量评审。
    try {
      if (
        ensureIndependentReviewerForCompletedChildren({
          pm2HandoffId: row.id,
          pm2SessionId: row.to_session_id,
          userId: input.userId,
          payload: parseJsonObject(row.payload_json) ?? {},
          resultJson: parseJsonObject(row.result_json) ?? {},
          children,
        })
      ) {
        return { status: 'noop' };
      }
    } catch (reviewerErr) {
      logGatewayWarn(
        `[pm2-quality-review] 补派独立评审失败，继续原质量评审：${
          reviewerErr instanceof Error ? reviewerErr.message : String(reviewerErr)
        }`,
      );
    }

    // 子任务以 `submit_execution_result status=blocked` 结束时，表示缺少外部前置条件
    // （例如业务基线材料/凭证），重派同一任务只会循环失败；直接升级给用户补齐输入。
    const blockedChildReason = resolveBlockedChildReason(children);

    markPm2QualityReviewAttempt(row.id, nowMs);
    const pm2SessionId = row.to_session_id;
    safeSetPm2Substate({
      sessionId: pm2SessionId,
      substate: 'reviewing',
      userId: input.userId,
      roleLayer: 'pm2',
    });

    const payload = parseJsonObject(row.payload_json);
    const resultJson = isRecord(payload?.['resultJson']) ? payload['resultJson'] : null;
    const teamWorkspaceId =
      typeof payload?.['teamWorkspaceId'] === 'string' ? payload['teamWorkspaceId'] : null;
    const specArtifactId =
      resultJson && typeof resultJson['specArtifactId'] === 'string'
        ? resultJson['specArtifactId']
        : null;
    const specContent = specArtifactId
      ? (sqliteGet<{ content: string }>(`SELECT content FROM artifacts WHERE id = ?`, [
          specArtifactId,
        ])?.content ?? '')
      : '';
    const constitutionBody = teamWorkspaceId
      ? (getTeamConstitution({ teamWorkspaceId, userId: input.userId })?.body ?? '')
      : '';

    const llmConfigs = await resolveQualityReviewLlmConfigs(input.userId);
    if (llmConfigs.length > 0) {
      const { requestWorkflowLlmCompletion } = await import('../../routes/workflow-llm.js');
      const instructionPrefix = await buildAuxiliaryTeamInstructionPrefix({
        userId: input.userId,
        sessionId: pm2SessionId,
        teamWorkspaceId,
        roleLayer: 'pm2',
      });
      const callLlm = async (system: string, user: string): Promise<string> => {
        const candidateErrors: string[] = [];
        let index = 0;
        for (const llmConfig of llmConfigs) {
          index += 1;
          try {
            return await requestWorkflowLlmCompletion({
              apiBaseUrl: llmConfig.apiBaseUrl,
              apiKey: llmConfig.apiKey,
              model: llmConfig.model,
              ...(llmConfig.providerType ? { providerType: llmConfig.providerType } : {}),
              ...(llmConfig.upstreamProtocol
                ? { upstreamProtocol: llmConfig.upstreamProtocol }
                : {}),
              ...(llmConfig.openaiFastMode === true ? { openaiFastMode: true } : {}),
              prompt: `${prependAuxiliaryTeamInstructionPrefix({
                instructionPrefix,
                prompt: system,
              })}\n\n---\n\n${user}`,
              temperature: 0.1,
              usageContext: {
                userId: input.userId,
                sessionId: pm2SessionId,
                layer: 'pm2',
                ...(typeof llmConfig.inputPricePerMillion === 'number'
                  ? { inputPricePerMillion: llmConfig.inputPricePerMillion }
                  : {}),
                ...(typeof llmConfig.outputPricePerMillion === 'number'
                  ? { outputPricePerMillion: llmConfig.outputPricePerMillion }
                  : {}),
                ...(typeof llmConfig.cacheReadPricePerMillion === 'number'
                  ? { cacheReadPricePerMillion: llmConfig.cacheReadPricePerMillion }
                  : {}),
                ...(typeof llmConfig.cacheWritePricePerMillion === 'number'
                  ? { cacheWritePricePerMillion: llmConfig.cacheWritePricePerMillion }
                  : {}),
              },
            });
          } catch (err) {
            const reason = errorToMessage(err);
            candidateErrors.push(`候选 ${index}: ${reason}`);
            if (index < llmConfigs.length) {
              logGatewayWarn(
                `[pm2-quality-review] 辅助 LLM 候选 ${index} 调用失败，尝试下一个：${reason}`,
              );
            }
          }
        }
        throw new Error(buildAllCandidatesFailedMessage(candidateErrors));
      };

      const report = await runReviewAggregation({
        userId: input.userId,
        pm2HandoffId: row.id,
        pm2SessionId,
        childHandoffs: children,
        specContent,
        constitutionBody,
        callLlm,
      });

      safeAppendPm2Message({
        sessionId: pm2SessionId,
        userId: input.userId,
        role: 'assistant',
        content: [{ type: 'text', text: report.reportMarkdown }],
      });

      if (report.overallVerdict === 'pass') {
        const didCompletePm2 = completeRunningHandoffById(row.id);
        if (didCompletePm2) {
          const updatedPm2 = getHandoffById(row.id);
          if (updatedPm2) {
            publishHandoffEvent({ type: 'handoff.completed', record: updatedPm2 });
          }
        }
        safeSetPm2Substate({
          sessionId: pm2SessionId,
          substate: 'completed',
          userId: input.userId,
          roleLayer: 'pm2',
        });

        // 向 reception session 回写最终完成消息，让用户在 reception 对话流中
        // 看到团队任务已全部完成。链路：pm2.from_session_id → pm1 session →
        // pm1 handoff.from_session_id → reception session。
        try {
          const pm1SessionId = sqliteGet<{ from_session_id: string }>(
            `SELECT from_session_id FROM handoff_records WHERE id = ? LIMIT 1`,
            [row.id],
          )?.from_session_id;
          if (pm1SessionId) {
            const receptionSessionId = sqliteGet<{ from_session_id: string }>(
              `SELECT from_session_id FROM handoff_records
               WHERE to_role_layer = 'pm1' AND to_session_id = ?
               ORDER BY created_at DESC LIMIT 1`,
              [pm1SessionId],
            )?.from_session_id;
            if (receptionSessionId) {
              appendSessionMessageV2({
                sessionId: receptionSessionId,
                userId: input.userId,
                role: 'assistant',
                agentId: 'interaction-agent',
                content: [
                  {
                    type: 'text',
                    text: '✅ 全部任务已完成并通过检查，可以查看各阶段的结果和产出物。',
                  },
                ],
                clientRequestId: `pm2:${row.id}:team-completed`,
              });
            }
          }
        } catch (receptionErr) {
          logGatewayWarn(
            `[pm2-quality-review] 向 reception 回写完成消息失败：${receptionErr instanceof Error ? receptionErr.message : String(receptionErr)}`,
          );
        }

        return { status: 'completed' };
      }

      // 读取全局升级轮次计数器：return-to-c 路径会创建全新 PM2 handoff（retry_count=0），
      // 导致 retry_count 无法反映实际循环次数。globalEscalationRound 从 PM2 payload 中读取，
      // 由 watcher 在创建 PM1→PM2 handoff 时从 PM1 的 escalationRound 传入。
      // 稳定性检查：对比上一轮审查结果，防止同一问题无限循环。
      // 如果连续两轮审查输出相同/相似的 ISSUE，说明 executor 无法自动修正，
      // 应直接升级给用户而非继续重试。
      const stabilityEscalation = checkStabilityEscalation(
        report,
        typeof payload?.['previousReviewIssuesJson'] === 'string'
          ? payload['previousReviewIssuesJson']
          : null,
      );

      const globalEscalationRound =
        typeof payload?.['globalEscalationRound'] === 'number' &&
        Number.isFinite(payload['globalEscalationRound'])
          ? Math.max(0, Math.floor(payload['globalEscalationRound']))
          : undefined;
      const persistedQualityReviewRound = readQualityReviewRound(payload);
      // 语义评审轮次独立于任务重派 retry_count：旧数据没有 qualityReviewRound 时，
      // 用 globalEscalationRound（跨 PM2 handoff 的规划退回轮次）兜底，仍不能用
      // retry_count —— 后者包含实现失败/基础设施故障造成的整链重派轮次。
      const previousQualityReviewRound = persistedQualityReviewRound ?? globalEscalationRound ?? 0;
      // 基础设施/进程重启导致的执行层失败（gateway restart 恢复耗尽）不应消耗
      // 语义评审轮次，也不应因 retry_count>=4 直接升级用户；用独立恢复轮次进行
      // 有限次自动重派，保留已完成任务、只重跑失败分支。
      const hasChildFailure = children.some(
        (child) => child.state === 'failed' || child.state === 'cancelled',
      );
      const redispatchScope = hasChildFailure ? 'partial' : 'quality';
      const infraFailure =
        !report.reviewLlmRan &&
        children.some(
          (child) =>
            (child.state === 'failed' || child.state === 'cancelled') &&
            /gateway-restart-recovery|gateway restart/i.test(child.failureReason ?? ''),
        );
      const previousInfraRecoveryRound = readInfraRecoveryRound(payload) ?? 0;
      const nextInfraRecoveryRound = infraFailure ? previousInfraRecoveryRound + 1 : 0;
      // 上方 `report.overallVerdict === 'pass'` 已提前 return；走到这里一定是未通过，
      // 只有真正跑过语义审查（reviewLlmRan=true）的失败才计入独立的语义评审轮次。
      const reviewLlmFailed = report.reviewLlmRan;
      const nextQualityReviewRound = reviewLlmFailed
        ? previousQualityReviewRound + 1
        : previousQualityReviewRound;
      const disposition = determineFailureDisposition({
        escalationRound: row.retry_count ?? 0,
        ...(globalEscalationRound !== undefined ? { globalEscalationRound } : {}),
        qualityReviewRound: previousQualityReviewRound,
        report,
      });
      const ownershipGuard =
        disposition.action === 'redispatch' || disposition.action === 'return-to-c'
          ? assessAutoRemediationOwnershipScope({ children, report })
          : { eligible: true };
      // 硬限制：实现失败/基础设施重派仍由 retry_count 兜底防止无限循环；
      // 语义审查（Spec/Quality Review）失败使用独立的 qualityReviewRound 计数，
      // 避免此前的任务重派把 Spec Review 的自动修正额度提前耗尽。
      const effectiveRetryCount = row.retry_count ?? 0;
      const effectiveDisposition = blockedChildReason
        ? {
            action: 'escalate-to-user' as const,
            reason: `执行层报告 blocked（缺少外部前置条件，自动重派无法解决），需要用户介入：${blockedChildReason}`,
          }
        : !ownershipGuard.eligible
          ? {
              action: 'escalate-to-user' as const,
              reason: ownershipGuard.reason ?? disposition.reason,
            }
          : reviewLlmFailed && previousQualityReviewRound >= 4
            ? {
                action: 'escalate-to-user' as const,
                reason: `PM2 已自动修正 ${previousQualityReviewRound} 轮质量审查仍未通过，需要用户介入：${disposition.reason}`,
              }
            : infraFailure && previousInfraRecoveryRound >= INFRA_REDISPATCH_LIMIT
              ? {
                  action: 'escalate-to-user' as const,
                  reason: `PM2 已因基础设施中断自动恢复 ${previousInfraRecoveryRound} 轮仍未完成，需要用户介入：${disposition.reason}`,
                }
              : !reviewLlmFailed && !infraFailure && effectiveRetryCount >= 4
                ? {
                    action: 'escalate-to-user' as const,
                    reason: `PM2 已重派 ${effectiveRetryCount} 轮仍未通过质量评审，需要用户介入：${disposition.reason}`,
                  }
                : stabilityEscalation
                  ? {
                      action: 'escalate-to-user' as const,
                      reason: `连续两轮审查输出相同/相似的 ISSUE（稳定性检查触发），executor 无法自动修正：${disposition.reason}`,
                    }
                  : disposition;
      // 构建结构化反馈：让 executor 看到具体的审查结果，而非模糊的 reason 字符串。
      // 语义审查按独立的 qualityReviewRound 计轮；前置失败仍按重派轮次展示。
      const currentRound = reviewLlmFailed
        ? nextQualityReviewRound
        : Math.max(globalEscalationRound ?? 0, effectiveRetryCount) + 1;
      // 从 qualityIssues 中尽量提取 failedItems 列表（结构化优先路径会写入“结构化 checklist 未通过：a；b”）
      const failedItemsFromIssues = report.qualityIssues
        .flatMap((issue) => {
          const match = issue.match(/结构化 checklist 未通过：(.+)$/);
          if (!match?.[1]) return [] as string[];
          return match[1]
            .split(/[；;]/)
            .map((part) => part.trim())
            .filter(Boolean);
        })
        .filter((item, index, arr) => arr.indexOf(item) === index);
      const structuredFeedback = [
        `⚠️ 第 ${currentRound} 轮质量审查（超过 4 轮将升级给用户）`,
        '',
        `**Spec Review**：${report.specReviewPassed ? '✅ 通过' : '❌ 未通过'}`,
        ...(report.specIssues.length > 0
          ? report.specIssues.map((issue, idx) => `  ${idx + 1}. ${issue}`)
          : report.specReviewPassed
            ? ['  所有验收场景已覆盖']
            : []),
        '',
        `**Quality Review**：${report.qualityReviewPassed ? '✅ 通过' : '❌ 未通过'}`,
        ...(report.qualityIssues.length > 0
          ? report.qualityIssues.map((issue, idx) => `  ${idx + 1}. ${issue}`)
          : report.qualityReviewPassed
            ? ['  代码质量和宪法合规']
            : []),
        ...(failedItemsFromIssues.length > 0
          ? ['', `**failedItems（请只修这些）**：${failedItemsFromIssues.join(', ')}`]
          : []),
        '',
        '**请重点修正以上标注的 ISSUE / failedItems。已通过的检查项无需重复修改。**',
        '**返工完成后必须再次调用 submit_execution_result（或 submit_review）提交硬契约。**',
      ].join('\n');

      const payloadWithDisposition = mergeReviewDispositionIntoPayload(payload, {
        action: effectiveDisposition.action,
        reason: effectiveDisposition.reason,
        status: 'pending',
        updatedAtMs: nowMs,
      });
      // 将结构化反馈写入 payload，PM2 runner 会优先使用此字段注入 executor context
      payloadWithDisposition['reviewStructuredFeedback'] = structuredFeedback;
      payloadWithDisposition['qualityReviewRound'] = nextQualityReviewRound;
      payloadWithDisposition['infraRecoveryRound'] = nextInfraRecoveryRound;
      payloadWithDisposition['redispatchScope'] = redispatchScope;
      if (failedItemsFromIssues.length > 0) {
        payloadWithDisposition['failedItems'] = failedItemsFromIssues;
      }
      // 合并稳定性检查数据：将当前 issues 写入 payload，供下一轮对比
      payloadWithDisposition['previousReviewIssuesJson'] = JSON.stringify({
        specIssues: report.specIssues,
        qualityIssues: report.qualityIssues,
        failedItems: failedItemsFromIssues,
      });
      writePm2PayloadJson(row.id, payloadWithDisposition);

      if (effectiveDisposition.action === 'redispatch') {
        recordTeamRuntimeIncident({
          category: 'handoff_failure',
          code: 'handoff-quality-review-redispatch',
          context: {
            handoffId: row.id,
            escalationRound: row.retry_count ?? 0,
            toSessionId: pm2SessionId,
          },
          message: effectiveDisposition.reason,
          severity: 'warning',
          timestamp: nowMs,
          userId: input.userId,
        });
        safeSetPm2Substate({
          sessionId: pm2SessionId,
          substate: 'dispatching',
          userId: input.userId,
          roleLayer: 'pm2',
        });
        safeAppendPm2Message({
          sessionId: pm2SessionId,
          userId: input.userId,
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: `⚠️ 实现型失败，准备重新派发。原因：${effectiveDisposition.reason}`,
            },
          ],
        });

        // 向 reception session 写消息让用户知道执行层在自动重试
        try {
          const pm1SessionId = sqliteGet<{ from_session_id: string }>(
            `SELECT from_session_id FROM handoff_records WHERE id = ? LIMIT 1`,
            [row.id],
          )?.from_session_id;
          if (pm1SessionId) {
            const receptionSessionId = sqliteGet<{ from_session_id: string }>(
              `SELECT from_session_id FROM handoff_records
               WHERE to_role_layer = 'pm1' AND to_session_id = ?
               ORDER BY created_at DESC LIMIT 1`,
              [pm1SessionId],
            )?.from_session_id;
            if (receptionSessionId) {
              appendSessionMessageV2({
                sessionId: receptionSessionId,
                userId: input.userId,
                role: 'assistant',
                agentId: 'interaction-agent',
                content: [
                  {
                    type: 'text',
                    text: [
                      `🔄 有些任务还没有顺利完成，团队正在自动重试（第 ${(row.retry_count ?? 0) + 1} 轮）…`,
                      '',
                      '**遇到的情况**：',
                      effectiveDisposition.reason,
                      '',
                      '团队会调整后重新执行相关任务。',
                    ].join('\n'),
                  },
                ],
                clientRequestId: `pm2:${row.id}:redispatch-notice`,
              });
            }
          }
        } catch {
          /* best-effort */
        }

        const didRetryPm2 = retryRunningHandoffById(row.id);
        if (didRetryPm2) {
          settleFailedChildren({ children, userId: input.userId });
          const updatedPm2 = getHandoffById(row.id);
          if (updatedPm2) {
            publishHandoffEvent({ type: 'handoff.reclaimed', record: updatedPm2 });
          }
        }
        return { status: 'reclaimed' };
      }

      if (effectiveDisposition.action === 'return-to-c') {
        settleFailedChildren({ children, userId: input.userId });
        recordTeamRuntimeIncident({
          category: 'handoff_failure',
          code: 'handoff-quality-review-return-to-c',
          context: {
            handoffId: row.id,
            escalationRound: row.retry_count ?? 0,
            toSessionId: pm2SessionId,
          },
          message: effectiveDisposition.reason,
          severity: 'warning',
          timestamp: nowMs,
          userId: input.userId,
        });
        safeSetPm2Substate({
          sessionId: pm2SessionId,
          substate: 'escalating',
          userId: input.userId,
          roleLayer: 'pm2',
        });

        // 构建质量反馈摘要：把评审报告中的具体问题整理成 PM1 能理解的反馈
        const returnToCRound = nextQualityReviewRound;
        const cleanIssues = (issues: string[]) =>
          issues.map((issue) => cleanUserFacingTaskTitle(issue, 120) || issue).filter(Boolean);
        const specIssues = cleanIssues(report.specIssues);
        const qualityIssues = cleanIssues(report.qualityIssues);
        const qualityFeedback = [
          `## 检查反馈（第 ${returnToCRound} 轮）`,
          '',
          `**需要调整的原因**：${effectiveDisposition.reason}`,
          '',
          `**需求核对中发现的问题**：`,
          ...(specIssues.length > 0
            ? specIssues.map((issue, idx) => `${idx + 1}. ${issue}`)
            : ['- 没有额外问题']),
          '',
          `**质量检查中发现的问题**：`,
          ...(qualityIssues.length > 0
            ? qualityIssues.map((issue, idx) => `${idx + 1}. ${issue}`)
            : ['- 没有额外问题']),
          '',
          `**请根据以上反馈调整方案和任务清单。**`,
        ].join('\n');

        safeAppendPm2Message({
          sessionId: pm2SessionId,
          userId: input.userId,
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: `⚠️ 规划型失败，自动退回 PM1 重新规划。\n\n${qualityFeedback}`,
            },
          ],
        });
        submitEscalationToReception({
          payload: {
            pm2HandoffId: row.id,
            reason: effectiveDisposition.reason,
            source: 'quality-review',
          },
          userId: input.userId,
          pm2HandoffId: row.id,
        });
        const didFailPm2 = failRunningHandoffById({
          handoffId: row.id,
          reason: effectiveDisposition.reason,
        });
        if (didFailPm2) {
          // 系统已自动创建新的 PM1 重规划派发，这条失败已被处置（handled）：
          // 写入 handled 标记，避免它继续作为未处理失败长期污染 runtime health。
          writePm2PayloadJson(row.id, {
            ...payloadWithDisposition,
            reviewDisposition: {
              action: 'return-to-c',
              reason: effectiveDisposition.reason,
              status: 'handled',
              updatedAtMs: nowMs,
            },
            reviewDispositionHandledAction: 'return-to-c',
            reviewDispositionHandledAt: nowMs,
          });
          const updatedPm2 = getHandoffById(row.id);
          if (updatedPm2) {
            publishHandoffEvent({
              type: 'handoff.failed',
              record: updatedPm2,
              payload: { reason: effectiveDisposition.reason },
            });
          }
        }
        safeSetPm2Substate({
          sessionId: pm2SessionId,
          substate: 'escalating',
          userId: input.userId,
          roleLayer: 'pm2',
        });

        // 自动创建新的 reception→PM1 handoff，带上质量反馈让 PM1 重新规划。
        // 查找原始的 reception session 和 sourceIntent：
        // PM2 handoff.from_session_id = PM1 session
        // PM1 handoff.from_session_id = reception session
        try {
          const pm1SessionId = sqliteGet<{ from_session_id: string }>(
            `SELECT from_session_id FROM handoff_records WHERE id = ? LIMIT 1`,
            [row.id],
          )?.from_session_id;
          if (pm1SessionId) {
            const receptionHandoff = sqliteGet<{ from_session_id: string; payload_json: string }>(
              `SELECT from_session_id, payload_json FROM handoff_records
                WHERE to_role_layer = 'pm1' AND to_session_id = ?
                ORDER BY created_at DESC LIMIT 1`,
              [pm1SessionId],
            );
            if (receptionHandoff?.from_session_id) {
              const receptionSessionId = receptionHandoff.from_session_id;
              const originalPayload = parseJsonObject(receptionHandoff.payload_json);
              const sourceIntent =
                typeof originalPayload?.['sourceIntent'] === 'string'
                  ? originalPayload['sourceIntent']
                  : '未提供意图';
              const teamWorkspaceId =
                typeof originalPayload?.['teamWorkspaceId'] === 'string'
                  ? originalPayload['teamWorkspaceId']
                  : null;

              const { createHandoff } = await import('../store/handoff-store.js');
              const newPm1Handoff = createHandoff({
                userId: input.userId,
                fromSessionId: receptionSessionId,
                fromRoleLayer: 'reception',
                toRoleLayer: 'pm1',
                idempotencyKey: `quality-feedback:pm1-replan:${row.id}`,
                notBeforeMs: computeAutoRetryAvailableAtMs(nextQualityReviewRound),
                clientRequestId: row.client_request_id ?? null,
                payload: {
                  sourceIntent,
                  rewrittenIntent: `【质量评审退回重新规划】${sourceIntent}\n\n---\n\n${qualityFeedback}`,
                  recommendedRole: 'planner',
                  recommendedNextStep:
                    '根据质量评审反馈修正 spec/plan/tasks，重点解决评审中指出的问题。',
                  teamWorkspaceId,
                  isQualityFeedback: true,
                  qualityFeedback,
                  previousPm2HandoffId: row.id,
                  escalationRound: nextQualityReviewRound,
                  qualityReviewRound: nextQualityReviewRound,
                },
              });
              publishHandoffEvent({ type: 'handoff.created', record: newPm1Handoff });

              // 向 reception session 写消息让用户知道团队在自动修正，并附带具体反馈
              try {
                appendSessionMessageV2({
                  sessionId: receptionSessionId,
                  userId: input.userId,
                  role: 'assistant',
                  agentId: 'interaction-agent',
                  content: [
                    {
                      type: 'text',
                      text: [
                        `🔄 检查发现当前方案需要优化，团队正在自动调整（第 ${returnToCRound} 轮）。`,
                        '',
                        '**需要调整的地方**：',
                        qualityFeedback,
                      ].join('\n'),
                    },
                  ],
                  clientRequestId: `pm2:${row.id}:auto-return-to-c`,
                });
              } catch {
                /* best-effort */
              }
            }
          }
        } catch (replanErr) {
          logGatewayWarn(
            `[pm2-quality-review] 自动退回 PM1 重新规划失败：${replanErr instanceof Error ? replanErr.message : String(replanErr)}`,
          );
        }

        return { status: 'failed' };
      }

      recordTeamRuntimeIncident({
        category: 'handoff_failure',
        code: 'handoff-quality-review-escalate-to-user',
        context: {
          handoffId: row.id,
          escalationRound: row.retry_count ?? 0,
          toSessionId: pm2SessionId,
        },
        message: effectiveDisposition.reason,
        severity: 'error',
        timestamp: nowMs,
        userId: input.userId,
      });
      safeSetPm2Substate({
        sessionId: pm2SessionId,
        substate: 'failed',
        userId: input.userId,
        roleLayer: 'pm2',
      });
      safeAppendPm2Message({
        sessionId: pm2SessionId,
        userId: input.userId,
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: `🔴 多次自动修正仍未通过评审，需要用户介入。\n\n**退回原因**：${effectiveDisposition.reason}\n\n**Spec Review 问题**：\n${report.specIssues.length > 0 ? report.specIssues.map((s, i) => `${i + 1}. ${s}`).join('\n') : '无'}\n\n**Quality Review 问题**：\n${report.qualityIssues.length > 0 ? report.qualityIssues.map((s, i) => `${i + 1}. ${s}`).join('\n') : '无'}`,
          },
        ],
      });
      // 向 reception 写详细的问题反馈，让用户能看到具体的评审问题而非只看到"需要介入"
      try {
        const pm1SessionId = sqliteGet<{ from_session_id: string }>(
          `SELECT from_session_id FROM handoff_records WHERE id = ? LIMIT 1`,
          [row.id],
        )?.from_session_id;
        if (pm1SessionId) {
          const receptionSessionId = sqliteGet<{ from_session_id: string }>(
            `SELECT from_session_id FROM handoff_records
             WHERE to_role_layer = 'pm1' AND to_session_id = ?
             ORDER BY created_at DESC LIMIT 1`,
            [pm1SessionId],
          )?.from_session_id;
          if (receptionSessionId) {
            appendSessionMessageV2({
              sessionId: receptionSessionId,
              userId: input.userId,
              role: 'assistant',
              agentId: 'interaction-agent',
              content: [
                {
                  type: 'text',
                  text: [
                    `⚠️ 团队已自动调整 ${row.retry_count ?? 0} 轮，仍有问题需要你确认。`,
                    '',
                    `**原因**：${effectiveDisposition.reason}`,
                    report.specIssues.length > 0
                      ? `**需求核对问题**：\n${report.specIssues.map((s, i) => `${i + 1}. ${cleanUserFacingTaskTitle(s, 120) || s}`).join('\n')}`
                      : '',
                    report.qualityIssues.length > 0
                      ? `**质量检查问题**：\n${report.qualityIssues.map((s, i) => `${i + 1}. ${cleanUserFacingTaskTitle(s, 120) || s}`).join('\n')}`
                      : '',
                    '',
                    '你可以：调整需求描述后重新发起，或直接告诉团队如何修正这些问题。',
                  ]
                    .filter(Boolean)
                    .join('\n'),
                },
              ],
              clientRequestId: `pm2:${row.id}:escalate-to-user`,
            });
          }
        }
      } catch {
        /* best-effort */
      }
      submitEscalationToReception({
        payload: {
          escalationRound: row.retry_count ?? 0,
          pm2HandoffId: row.id,
          reason: effectiveDisposition.reason,
          source: 'quality-review-escalation',
        },
        userId: input.userId,
        pm2HandoffId: row.id,
      });
      const didFailPm2 = failRunningHandoffById({
        handoffId: row.id,
        reason: effectiveDisposition.reason,
      });
      if (didFailPm2) {
        const updatedPm2 = getHandoffById(row.id);
        if (updatedPm2) {
          publishHandoffEvent({
            type: 'handoff.failed',
            record: updatedPm2,
            payload: { reason: effectiveDisposition.reason },
          });
        }
      }
      return { status: 'failed' };
    }

    const unverified = children.filter(
      (child) =>
        child.toRoleLayer === 'executor' &&
        child.state === 'completed' &&
        executionVerificationCoverage(
          { userId: input.userId, sessionId: child.toSessionId ?? '', handoffId: child.id },
          typeof child.resultJson === 'string'
            ? parseJsonObject(child.resultJson)
            : child.resultJson,
        ).verified === 0,
    );
    if (unverified.length > 0) {
      const reason = `缺少可核验执行证据：${unverified.map((child) => child.id).join(', ')}；未完成质量验收，需要用户介入`;
      safeAppendPm2Message({
        sessionId: pm2SessionId,
        userId: input.userId,
        role: 'assistant',
        content: [{ type: 'text', text: reason }],
      });
      const didFail = failRunningHandoffById({ handoffId: row.id, reason });
      safeSetPm2Substate({
        sessionId: pm2SessionId,
        userId: input.userId,
        roleLayer: 'pm2',
        substate: 'failed',
      });
      const updated = getHandoffById(row.id);
      if (didFail && updated)
        publishHandoffEvent({ type: 'handoff.failed', record: updated, payload: { reason } });
      return { status: 'failed' };
    }
    const completed = children.filter((child) => child.state === 'completed').length;
    const failed = children.filter((child) => child.state === 'failed').length;
    const summary = [
      `## 质量评审总结（d.4 降级模式）`,
      '',
      `所有执行层任务已完成（无 LLM 配置，跳过 spec/quality review）：`,
      `- ✅ 成功：${completed}`,
      `- ❌ 失败：${failed}`,
    ].join('\n');
    safeAppendPm2Message({
      sessionId: pm2SessionId,
      userId: input.userId,
      role: 'assistant',
      content: [{ type: 'text', text: summary }],
    });

    if (failed > 0) {
      if (blockedChildReason) {
        const reason = `执行层报告 blocked（缺少外部前置条件，自动重派无法解决），需要用户介入：${blockedChildReason}`;
        writePm2PayloadJson(
          row.id,
          mergeReviewDispositionIntoPayload(payload, {
            action: 'escalate-to-user',
            reason,
            status: 'pending',
            updatedAtMs: nowMs,
          }),
        );
        const didFailPm2 = failRunningHandoffById({ handoffId: row.id, reason });
        if (didFailPm2) {
          const updatedPm2 = getHandoffById(row.id);
          if (updatedPm2) {
            publishHandoffEvent({
              type: 'handoff.failed',
              record: updatedPm2,
              payload: { reason },
            });
          }
        }
        safeSetPm2Substate({
          sessionId: pm2SessionId,
          substate: 'failed',
          userId: input.userId,
          roleLayer: 'pm2',
        });
        submitEscalationToReception({
          payload: { pm2HandoffId: row.id, reason, source: 'quality-review-blocked' },
          userId: input.userId,
          pm2HandoffId: row.id,
        });
        return { status: 'failed' };
      }
      const reason = `quality-review-degraded-summary-failed:${failed}`;
      writePm2PayloadJson(
        row.id,
        mergeReviewDispositionIntoPayload(payload, {
          action: 'redispatch',
          reason,
          status: 'pending',
          updatedAtMs: nowMs,
        }),
      );
      // 不直接 failed 停止，改为重试 PM2（让 executor 重新执行失败的任务）。
      // 检查重试次数，超过上限才 failed。
      const currentRetryCount = row.retry_count ?? 0;
      if (currentRetryCount >= 4) {
        const didFailPm2 = failRunningHandoffById({
          handoffId: row.id,
          reason,
        });
        if (didFailPm2) {
          const updatedPm2 = getHandoffById(row.id);
          if (updatedPm2) {
            publishHandoffEvent({
              type: 'handoff.failed',
              record: updatedPm2,
              payload: { reason },
            });
          }
        }
        safeSetPm2Substate({
          sessionId: pm2SessionId,
          substate: 'failed',
          userId: input.userId,
          roleLayer: 'pm2',
        });
        return { status: 'failed' };
      }
      // 重试 PM2
      safeSetPm2Substate({
        sessionId: pm2SessionId,
        substate: 'dispatching',
        userId: input.userId,
        roleLayer: 'pm2',
      });
      const didRetryPm2 = retryRunningHandoffById(row.id);
      if (didRetryPm2) {
        settleFailedChildren({ children, userId: input.userId });
        const updatedPm2 = getHandoffById(row.id);
        if (updatedPm2) {
          publishHandoffEvent({ type: 'handoff.reclaimed', record: updatedPm2 });
        }
      }
      return { status: 'reclaimed' };
    }

    const didCompletePm2 = completeRunningHandoffById(row.id);
    if (didCompletePm2) {
      const updatedPm2 = getHandoffById(row.id);
      if (updatedPm2) {
        publishHandoffEvent({ type: 'handoff.completed', record: updatedPm2 });
      }
    }
    safeSetPm2Substate({
      sessionId: pm2SessionId,
      substate: 'completed',
      userId: input.userId,
      roleLayer: 'pm2',
    });
    return { status: 'completed' };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    markPm2QualityReviewRetryableFailure(input.pm2HandoffId, reason, input.nowMs ?? Date.now());
    recordTeamRuntimeIncident({
      category: 'handoff_failure',
      code: 'handoff-quality-review-failed',
      context: {
        handoffId: input.pm2HandoffId,
      },
      message: reason,
      severity: 'warning',
      timestamp: input.nowMs ?? Date.now(),
      userId: input.userId,
    });
    const pm2SessionId = sqliteGet<{ to_session_id: string | null }>(
      `SELECT to_session_id FROM handoff_records WHERE id = ? LIMIT 1`,
      [input.pm2HandoffId],
    )?.to_session_id;
    if (pm2SessionId) {
      safeAppendPm2Message({
        sessionId: pm2SessionId,
        userId: input.userId,
        role: 'assistant',
        content: [
          { type: 'text', text: `⚠️ Quality Review 执行失败，将稍后自动重试。原因：${reason}` },
        ],
      });
    }
    return { status: 'retryable-error' };
  } finally {
    inFlightPm2QualityReviews.delete(input.pm2HandoffId);
  }
}

/**
 * PM2 质量评审判定 redispatch / return-to-c 后，本轮失败的子 handoff 已被系统接管：
 * 把它们从 failed 收敛为 cancelled（保留 failure_reason），避免这批已处理失败继续
 * 计入 handoff_failure 告警、或在后续「重试可恢复失败」中被重复重派。
 */
function settleFailedChildren(input: { children: HandoffRecord[]; userId: string }): void {
  const failedIds = input.children
    .filter((child) => child.state === 'failed')
    .map((child) => child.id);
  if (failedIds.length === 0) {
    return;
  }
  const dismissedIds = autoDismissFailedHandoffs({
    userId: input.userId,
    handoffIds: failedIds,
  });
  for (const handoffId of dismissedIds) {
    const record = getHandoffById(handoffId);
    if (record) {
      publishHandoffEvent({
        type: 'handoff.cancelled',
        record,
        payload: { reason: 'handled-by-pm2-quality-review' },
      });
    }
  }
}

function submitEscalationToReception(input: {
  payload: Record<string, unknown>;
  userId: string;
  pm2HandoffId: string;
}): void {
  const pm2Context = sqliteGet<{ from_session_id: string; to_session_id: string | null }>(
    `SELECT from_session_id, to_session_id FROM handoff_records WHERE id = ? LIMIT 1`,
    [input.pm2HandoffId],
  );
  const receptionSession = sqliteGet<{ from_session_id: string }>(
    `SELECT from_session_id FROM handoff_records
       WHERE to_role_layer = 'pm1' AND to_session_id = (
         SELECT from_session_id FROM handoff_records WHERE id = ?
       ) LIMIT 1`,
    [input.pm2HandoffId],
  );
  if (!receptionSession) {
    return;
  }
  submitInboundMessage({
    userId: input.userId,
    toSessionId: receptionSession.from_session_id,
    fromRoleLayer: 'pm2',
    messageType: 'escalation_request',
    payload: {
      ...input.payload,
      ...(pm2Context?.to_session_id ? { fromSessionId: pm2Context.to_session_id } : {}),
      ...(pm2Context?.from_session_id ? { pm1SessionId: pm2Context.from_session_id } : {}),
      pm2HandoffId: input.pm2HandoffId,
    },
  });
}

function mergePm2ResultJson(handoffId: string, patch: Record<string, unknown>): void {
  const row = sqliteGet<{ result_json: string | null }>(
    `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
    [handoffId],
  );
  const current = parsePm2ResultJson(row?.result_json);
  sqliteRun(
    `UPDATE handoff_records
        SET result_json = ?,
            updated_at = datetime('now')
      WHERE id = ?`,
    [JSON.stringify({ ...current, ...patch }), handoffId],
  );
}

function writePm2PayloadJson(handoffId: string, payload: unknown): void {
  sqliteRun(
    `UPDATE handoff_records
        SET payload_json = ?,
            updated_at = datetime('now')
      WHERE id = ?`,
    [JSON.stringify(payload ?? {}), handoffId],
  );
}

function parsePm2ResultJson(resultJson: string | null | undefined): Pm2ResultJson | null {
  if (!resultJson) {
    return null;
  }
  try {
    const parsed = JSON.parse(resultJson) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const INFRA_REDISPATCH_LIMIT = 8;

/** 读取 payload 中独立的质量评审失败轮次（缺失/非法返回 undefined）。 */
function readQualityReviewRound(
  payload: Record<string, unknown> | null | undefined,
): number | undefined {
  const value = payload?.['qualityReviewRound'];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.floor(value));
}

/** 读取基础设施中断自动恢复轮次（缺失/非法返回 undefined）。 */
function readInfraRecoveryRound(
  payload: Record<string, unknown> | null | undefined,
): number | undefined {
  const value = payload?.['infraRecoveryRound'];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.floor(value));
}

function resolveChildResultObject(resultJson: unknown): Record<string, unknown> | null {
  if (typeof resultJson === 'string') {
    return parseJsonObject(resultJson);
  }
  return isRecord(resultJson) ? resultJson : null;
}

/**
 * 找出以「外部条件阻塞（blocked）」结束的失败子任务并返回可用于提示用户的原因。
 * blocked 不是实现缺陷（如缺源项目材料、凭证或用户确认），自动重派同一个任务
 * 无法改变外部条件，只会白耗轮次；应直接升级给用户。
 */
function resolveBlockedChildReason(children: HandoffRecord[]): string | null {
  for (const child of children) {
    if (child.state !== 'failed') continue;
    const result = resolveChildResultObject(child.resultJson);
    const status = typeof result?.['status'] === 'string' ? result['status'] : null;
    const failureReason = child.failureReason ?? '';
    const isBlocked = status === 'blocked' || /报告\s*blocked/i.test(failureReason);
    if (!isBlocked) continue;
    const blockedReason =
      typeof result?.['blockedReason'] === 'string' && result['blockedReason'].trim().length > 0
        ? result['blockedReason'].trim()
        : null;
    const summary =
      typeof result?.['summary'] === 'string' && result['summary'].trim().length > 0
        ? result['summary'].trim()
        : null;
    return blockedReason ?? summary ?? (failureReason || '执行层报告 blocked');
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function resolveQualityReviewLlmConfigs(
  userId: string,
): Promise<ResolvedAuxiliaryLlmConfig[]> {
  const auxiliaryLlmConfig = await import('../../provider/auxiliary-llm-config.js');
  if (typeof auxiliaryLlmConfig.resolveAuxiliaryLlmConfigCandidates === 'function') {
    return auxiliaryLlmConfig.resolveAuxiliaryLlmConfigCandidates(userId);
  }
  const single = await auxiliaryLlmConfig.resolveAuxiliaryLlmConfig(userId);
  return single ? [single] : [];
}

function errorToMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function buildAllCandidatesFailedMessage(candidateErrors: string[]): string {
  if (candidateErrors.length === 0) {
    return '辅助 LLM 候选为空';
  }
  if (candidateErrors.length === 1) {
    return candidateErrors[0]?.replace(/^候选 1: /, '') ?? '辅助 LLM 调用失败';
  }
  return `所有辅助 LLM 候选均失败：${candidateErrors.join('；')}`;
}

function safeAppendPm2Message(input: Parameters<typeof appendSessionMessageV2>[0]): void {
  try {
    appendSessionMessageV2(input);
  } catch (err) {
    logGatewayWarn(
      `[pm2-quality-review] appendSessionMessageV2 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function safeSetPm2Substate(input: Parameters<typeof setSubstate>[0]): void {
  try {
    setSubstate(input);
  } catch (err) {
    logGatewayWarn(
      `[pm2-quality-review] setSubstate 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
