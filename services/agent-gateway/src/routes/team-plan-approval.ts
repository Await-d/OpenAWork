/**
 * 团队接待层方案审批通过后的自动实施衔接。
 *
 * 普通对话的 clarify 模式在 `ExitPlanMode` 被批准后会切回 coding 并续跑当前会话；
 * 团队接待层不能走同一条「续跑接待模型」路径——真正的实施必须由
 * `reception → pm1` handoff 启动，否则接待层只有只读工具，批准后会停在半路。
 *
 * 因此当 **团队 reception 会话** 的 `ExitPlanMode` 审批通过时：
 *   1. 从审批问题载荷中恢复方案摘要；
 *   2. 把“已批准方案 + 明确开始实施”作为一次新的 reception 输入交给
 *      `orchestrateReceptionInput`，由既有的改写 → PM1 → PM2 → executor 链路接管；
 *   3. 跳过普通对话那条 `resumeAnsweredQuestionRequest` 续跑，避免两套机制并发。
 */

import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import { shouldExitPlanModeFromAnswers } from '../tools/plan-mode-tools.js';

const MAX_APPROVED_PLAN_CONTEXT_CHARS = 6000;

export interface ExitPlanQuestionPayloadInput {
  request_payload_json: string | null;
  questions_json: string | null;
  answers: string[][];
}

function parseJsonObject(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** 从 ExitPlanMode 的待审批载荷中恢复方案摘要（兼容旧问题文本载荷）。 */
export function extractApprovedPlanText(input: ExitPlanQuestionPayloadInput): string {
  const payload = parseJsonObject(input.request_payload_json);
  const rawInput = payload?.['rawInput'];
  if (typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
    const plan = (rawInput as Record<string, unknown>)['plan'];
    if (typeof plan === 'string' && plan.trim().length > 0) return plan.trim();
  }
  try {
    const questions = JSON.parse(input.questions_json ?? '[]') as unknown;
    const first = Array.isArray(questions) ? (questions[0] as Record<string, unknown>) : null;
    const question = typeof first?.['question'] === 'string' ? first['question'] : '';
    const marker = '是否批准当前计划并立即开始实现？';
    const index = question.indexOf(marker);
    if (index >= 0) {
      const plan = question.slice(index + marker.length).trim();
      if (plan.length > 0) return plan;
    }
  } catch {
    // 问题文本损坏时退回空方案摘要
  }
  return '';
}

export interface ApprovedTeamPlanOrchestration {
  shouldOrchestrate: boolean;
  reason: string;
  orchestrateInput?: {
    userId: string;
    receptionSessionId: string;
    userIntent: string;
    context: string;
    approvedPlan?: string;
    teamWorkspaceId: string | null;
    clientIdempotencyKey: string;
    persistUserMessage: false;
    persistAckMessage: true;
  };
}

export function resolveApprovedTeamPlanOrchestration(input: {
  sessionId: string;
  ownerUserId: string;
  requestId: string;
  question: ExitPlanQuestionPayloadInput;
}): ApprovedTeamPlanOrchestration {
  if (!shouldExitPlanModeFromAnswers(input.question.answers)) {
    return { shouldOrchestrate: false, reason: 'not-approved' };
  }
  const session = sqliteGet<{
    id: string;
    user_id: string;
    role_layer: string | null;
    metadata_json: string | null;
  }>(
    `SELECT id, user_id, role_layer, metadata_json
       FROM sessions
      WHERE id = ? AND user_id = ?
      LIMIT 1`,
    [input.sessionId, input.ownerUserId],
  );
  if (!session) return { shouldOrchestrate: false, reason: 'session-not-found' };
  if (session.role_layer !== 'reception') {
    return { shouldOrchestrate: false, reason: 'not-reception' };
  }
  const metadata = parseSessionMetadataJson(session.metadata_json ?? '{}');
  const isTeam =
    typeof metadata['teamWorkspaceId'] === 'string' ||
    metadata['teamDefinition'] !== undefined ||
    metadata['teamRoleInstance'] !== undefined;
  if (!isTeam) return { shouldOrchestrate: false, reason: 'not-team-session' };

  const plan = extractApprovedPlanText(input.question);
  const planForContext =
    plan.length > MAX_APPROVED_PLAN_CONTEXT_CHARS
      ? `${plan.slice(0, MAX_APPROVED_PLAN_CONTEXT_CHARS)}\n…（方案过长，已截断）`
      : plan;
  const userIntent = '确认执行已批准方案并开始实施';
  const context = planForContext
    ? `用户已在方案审批中批准以下方案，请严格按该方案进入实施并生成任务清单：\n${planForContext}`
    : '用户已在方案审批中批准方案，请立即进入实施并生成任务清单。';
  return {
    shouldOrchestrate: true,
    reason: 'team-plan-approved',
    orchestrateInput: {
      userId: session.user_id,
      receptionSessionId: session.id,
      userIntent,
      context,
      ...(planForContext ? { approvedPlan: planForContext } : {}),
      teamWorkspaceId:
        typeof metadata['teamWorkspaceId'] === 'string' ? metadata['teamWorkspaceId'] : null,
      clientIdempotencyKey: `team-plan-approved:${input.requestId}`,
      persistUserMessage: false,
      persistAckMessage: true,
    },
  };
}

/**
 * 同步判断并在后台启动团队方案的实施编排；返回 true 表示调用方应跳过
 * 普通对话的 `resumeAnsweredQuestionRequest`。
 */
export function maybeOrchestrateApprovedTeamPlan(input: {
  sessionId: string;
  ownerUserId: string;
  requestId: string;
  question: ExitPlanQuestionPayloadInput;
}): boolean {
  const resolved = resolveApprovedTeamPlanOrchestration(input);
  if (!resolved.shouldOrchestrate || !resolved.orchestrateInput) return false;
  const orchestrateInput = resolved.orchestrateInput;
  void import('../handoff/runner/reception-orchestrator.js')
    .then(({ orchestrateReceptionInput }) => orchestrateReceptionInput(orchestrateInput))
    .catch((error: unknown) => {
      logGatewayWarn(
        `[team-plan-approval] 已批准方案启动实施失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  return true;
}
