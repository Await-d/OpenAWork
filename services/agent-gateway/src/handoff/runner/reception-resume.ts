import { sqliteGet } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { resolveSessionWorkspacePath } from '../../session/session-workspace-resolution.js';
import { buildReceptionConversationHistory } from './reception-conversation-history.js';
import {
  isResumeCommandIntent,
  shouldAdoptWorkspaceArtifactsForIntent,
  type RouteLlmContext,
} from './reception-router.js';
import {
  readWorkspaceTaskSnapshot,
  type WorkspaceTaskSnapshot,
} from '../../team/workspace-task-snapshot.js';
import {
  buildTeamResumeContext,
  listTeamResumeIntakeHandoffs,
  resolveTeamRootSessionId,
  type TeamResumeContext,
  type TeamResumeHandoff,
} from '../../team/team-resume-context.js';
import { createHandoff } from '../store/handoff-store.js';
import { publishHandoffEvent, publishTeamEvent } from '../bus/team-events-bus.js';
import { setSubstate, SUBSTATES_RECEPTION } from '../store/substate-store.js';
import { FALLBACK_ACK_ALREADY_RUNNING, writeAck, writeAckOnce } from './reception-ack.js';
import {
  hasActiveHandoffFor,
  supersedeFailedHandoffsForNewRound,
} from './reception-round-guards.js';
import type { OrchestrateReceptionResult } from './reception-orchestrator.js';

// ─── 路径 D：resume 续接逻辑 ─────────────────────────────────────────────────

/**
 * 自动识别 reception 会话工作区 `.agentdocs/tasks.md` 的待办任务摘要。
 *
 * 供 interaction-agent 意图改写使用：新会话的数据库任务图可能为空，但工作区里
 * 已有上一轮规划留下的任务清单，改写时必须把它作为事实带入。
 */
export async function loadWorkspaceSnapshotForReception(input: {
  userId: string;
  receptionSessionId: string;
}): Promise<WorkspaceTaskSnapshot | null> {
  try {
    const sessionRow = sqliteGet<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
      [input.receptionSessionId, input.userId],
    );
    if (!sessionRow?.metadata_json) return null;
    const workspacePath = resolveSessionWorkspacePath({
      metadataJson: sessionRow.metadata_json,
      sessionId: input.receptionSessionId,
      userId: input.userId,
    });
    if (!workspacePath) return null;
    return await readWorkspaceTaskSnapshot(workspacePath);
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 读取工作区任务上下文失败：${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

export function workspacePlanningArtifactsReady(snapshot: WorkspaceTaskSnapshot | null): boolean {
  return Boolean(
    snapshot &&
    snapshot.pendingTaskCount > 0 &&
    ['spec.md', 'plan.md', 'tasks.md'].every((file) => snapshot.artifactFiles.includes(file)),
  );
}

/**
 * 为 LLM 路由器构建任务上下文摘要。
 *
 * 查找当前 reception session 关联的 team root session，如果有未完成任务，
 * 把任务标题和状态做成简短摘要，让 LLM 能据此判断用户是否想续接。
 * 失败时返回 null（LLM 在无上下文情况下会默认走 orchestrate）。
 */
export async function buildRouteLlmContext(input: {
  userId: string;
  receptionSessionId: string;
  streamClientRequestId?: string | null;
  conversationHistory?: string | null;
}): Promise<RouteLlmContext | null> {
  // 主对话历史是独立于任务图的上下文：即使没有任何未完成任务，
  // 也要把「刚才那个」「对，就这样」这类指代带进路由判断。
  const conversationHistory =
    input.conversationHistory !== undefined
      ? input.conversationHistory
      : buildReceptionConversationHistory({
          sessionId: input.receptionSessionId,
          userId: input.userId,
          excludeClientRequestId: input.streamClientRequestId ?? null,
        });
  const withHistory = (
    base: Pick<RouteLlmContext, 'previousTaskSummary' | 'incompleteTaskCount'>,
  ): RouteLlmContext => (conversationHistory ? { ...base, conversationHistory } : base);
  const emptyContext = { previousTaskSummary: null, incompleteTaskCount: 0 };

  try {
    const sessionRow = sqliteGet<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
      [input.receptionSessionId, input.userId],
    );
    if (!sessionRow) {
      return conversationHistory ? withHistory(emptyContext) : null;
    }

    const rootSessionId = resolveTeamRootSessionId({
      metadataJson: sessionRow.metadata_json,
      sessionId: input.receptionSessionId,
      userId: input.userId,
    });
    if (!rootSessionId) {
      return conversationHistory ? withHistory(emptyContext) : null;
    }

    const resumeContext = await buildTeamResumeContext({
      rootSessionId,
      userId: input.userId,
    });
    if (!resumeContext) {
      return withHistory(emptyContext);
    }

    const taskLines = resumeContext.incompleteTasks
      .slice(0, 5)
      .map(
        (task, index) =>
          `${index + 1}. ${task.title}（${taskStatusLabel(task.status)}${task.roleLayer ? ` / ${task.roleLayer}` : ''}）`,
      );
    // 规划阶段失败时任务图可能为空，但上一轮 handoff 的 payload 仍带着原始任务目标；
    // 不把这段目标给路由器，模型就会以为本会话「没有历史任务」，把「继续」判成 CLARIFY。
    const handoffLines = resumeContext.activeHandoffs
      .map((handoff) => ({ handoff, goal: resolveResumeHandoffGoal(handoff) }))
      .filter((entry): entry is { handoff: TeamResumeHandoff; goal: string } => entry.goal !== null)
      .slice(0, 3)
      .map(({ handoff, goal }, index) => {
        return `${index + 1}. ${goal}（${handoff.state} / ${handoff.toRoleLayer}${
          handoff.failureReason ? ` / ${handoff.failureReason.slice(0, 120)}` : ''
        }）`;
      });
    const summaryParts: string[] = [];
    if (taskLines.length > 0) {
      summaryParts.push(`未完成任务：\n${taskLines.join('\n')}`);
    }
    if (handoffLines.length > 0) {
      summaryParts.push(`最近任务目标：\n${handoffLines.join('\n')}`);
    }
    if (summaryParts.length === 0) {
      return withHistory(emptyContext);
    }

    return withHistory({
      previousTaskSummary: summaryParts.join('\n'),
      incompleteTaskCount: resumeContext.incompleteTasks.length + handoffLines.length,
    });
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 构建 LLM 路由上下文失败：${err instanceof Error ? err.message : String(err)}`,
    );
    return conversationHistory ? withHistory(emptyContext) : null;
  }
}

interface TryResumeResult {
  handled: boolean;
  result?: OrchestrateReceptionResult;
  /** 当 handled=false 时，给用户的降级提示（可选） */
  fallbackMessage?: string;
}

const RESUME_INTENT_TEMPLATE_PREFIX = '【续接模式】';

function isResumeTemplateIntent(intent: string | null | undefined): boolean {
  return typeof intent === 'string' && intent.trim().startsWith(RESUME_INTENT_TEMPLATE_PREFIX);
}

function isResumeCommandLiteral(intent: string | null | undefined): boolean {
  return typeof intent === 'string' && isResumeCommandIntent(intent.trim());
}

function readUsableResumeIntent(intent: string | null | undefined): string | null {
  if (typeof intent !== 'string') return null;
  const trimmed = intent.trim();
  if (!trimmed) return null;
  if (isResumeTemplateIntent(trimmed)) return null;
  if (isResumeCommandLiteral(trimmed)) return null;
  return trimmed;
}

function resolveResumeHandoffIntent(handoff: TeamResumeHandoff | null): {
  sourceIntent: string | null;
  goal: string | null;
} {
  if (!handoff) {
    return { sourceIntent: null, goal: null };
  }
  const sourceIntent = readUsableResumeIntent(handoff.sourceIntent);
  const rewrittenIntent = readUsableResumeIntent(handoff.rewrittenIntent);
  const rewrittenIsTemplate = isResumeTemplateIntent(handoff.rewrittenIntent);
  const goal =
    sourceIntent && (rewrittenIsTemplate || !rewrittenIntent)
      ? sourceIntent
      : (rewrittenIntent ?? sourceIntent);
  return {
    sourceIntent: sourceIntent ?? rewrittenIntent,
    goal,
  };
}

/**
 * 取 handoff 携带的原任务目标。
 *
 * 续接 handoff 自身的 rewrittenIntent 是「【续接模式】…」指令模板，再次续接时
 * 应回到它的 sourceIntent（始终是用户最初的任务表述），避免把续接模板层层嵌套。
 * 同时过滤「继续 / 重试」等续接指令字面量，避免被当成原任务目标继续传播。
 */
function resolveResumeHandoffGoal(handoff: TeamResumeHandoff): string | null {
  return resolveResumeHandoffIntent(handoff).goal;
}

/**
 * 尝试续接上次未完成任务。
 *
 * 流程：
 *   1. 从 reception session 的 metadata 解析出 team root session id
 *   2. 构建 team resume context（未完成任务 / 活跃 handoff / 已有产物）
 *   3. 如果有可恢复的工作 → 创建 handoff(reception→pm1)，payload 标记 isResume=true，
 *      把 resume context 摘要注入 payload，PM1 收到后优先续接而非重新规划
 *   4. 如果没有可恢复的工作 → 返回 handled=false，降级走路径 C
 */
export async function tryResumePreviousWork(input: {
  userId: string;
  receptionSessionId: string;
  userIntent: string;
  teamWorkspaceId: string | null;
  persistAck: boolean;
  streamClientRequestId: string;
}): Promise<TryResumeResult> {
  // 1. 解析 root session id
  const sessionRow = sqliteGet<{ metadata_json: string | null }>(
    `SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.receptionSessionId, input.userId],
  );
  if (!sessionRow) {
    return { handled: false };
  }

  const rootSessionId = resolveTeamRootSessionId({
    metadataJson: sessionRow.metadata_json,
    sessionId: input.receptionSessionId,
    userId: input.userId,
  });
  if (!rootSessionId) {
    // 没有 team metadata → 不是 team session，无法续接
    return { handled: false };
  }

  // 2. 构建 resume context
  let resumeContext: TeamResumeContext | null = null;
  try {
    resumeContext = await buildTeamResumeContext({
      rootSessionId,
      userId: input.userId,
    });
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 构建 resume context 失败：${err instanceof Error ? err.message : String(err)}`,
    );
    return { handled: false };
  }

  // 3. 检查是否有可恢复的工作
  if (!resumeContext || !hasRecoverableWork(resumeContext)) {
    return {
      handled: false,
      fallbackMessage: `当前没有未完成的任务可以续接。我会把你的输入当作新需求处理。`,
    };
  }

  // 4. 有可恢复的工作 → 创建 resume handoff，跳过 LLM 意图改写
  const incompleteTaskSummary = resumeContext.incompleteTasks
    .slice(0, 5)
    .map(
      (task, index) =>
        `${index + 1}. ${task.title}（${taskStatusLabel(task.status)}${task.roleLayer ? ` / ${task.roleLayer}` : ''}）`,
    )
    .join('\n');
  // 上一轮 handoff 的原始目标必须带进续接 handoff：规划层在生成任务图前失败时
  // 没有任何 task / artifact 可读，只给 PM1「继续」二字会让它忘记本会话的任务。
  // 优先取接待层 → 规划层的 handoff：下游派发 handoff 的 goal 只是单个子任务，
  // 不能拿来当整场会话的原任务目标。当前活跃 handoff 里没有可用 intake 目标时，
  // 回溯会话树历史 reception→pm1 handoff（包括已终结的）找回原始任务。
  const activeIntakeHandoff =
    resumeContext.activeHandoffs.find((handoff) => {
      if (handoff.fromRoleLayer !== 'reception' || handoff.toRoleLayer !== 'pm1') {
        return false;
      }
      return resolveResumeHandoffIntent(handoff).goal !== null;
    }) ?? null;
  const intakeHandoff =
    activeIntakeHandoff ??
    listTeamResumeIntakeHandoffs({
      rootSessionId,
      userId: input.userId,
    }).find((handoff) => resolveResumeHandoffIntent(handoff).goal !== null) ??
    null;
  const resolvedIntakeIntent = resolveResumeHandoffIntent(intakeHandoff);
  const fallbackGoalFromContext =
    resumeContext.incompleteTasks
      .slice(0, 3)
      .map((task) => task.title.trim())
      .filter((title) => title.length > 0)
      .join('；') ||
    resumeContext.artifacts[0]?.title.trim() ||
    null;
  const originalGoal = resolvedIntakeIntent.goal ?? fallbackGoalFromContext;
  const nonCommandUserIntent = isResumeCommandLiteral(input.userIntent)
    ? null
    : input.userIntent.trim() || null;
  const originalSourceIntent =
    resolvedIntakeIntent.sourceIntent ?? nonCommandUserIntent ?? originalGoal;
  const resumeSummaryParts = [
    originalGoal ? `原任务目标：${originalGoal}` : null,
    incompleteTaskSummary
      ? `未完成任务概览：\n${incompleteTaskSummary}`
      : originalGoal
        ? null
        : '未完成任务概览：\n（暂无任务图记录）',
  ].filter((part): part is string => part !== null);
  const rewrittenIntent = [
    '【续接模式】用户请求继续上次未完成的任务。',
    ...resumeSummaryParts,
  ].join('\n\n');

  const workspaceSnapshot = await loadWorkspaceSnapshotForReception({
    userId: input.userId,
    receptionSessionId: input.receptionSessionId,
  });
  const reuseWorkspaceArtifacts =
    shouldAdoptWorkspaceArtifactsForIntent(input.userIntent, { resume: true }) &&
    workspacePlanningArtifactsReady(workspaceSnapshot);

  if (hasActiveHandoffFor(input.receptionSessionId)) {
    if (input.persistAck) {
      writeAckOnce(
        input.userId,
        input.receptionSessionId,
        FALLBACK_ACK_ALREADY_RUNNING,
        `${input.streamClientRequestId}:already-running:ack`,
      );
    }
    return {
      handled: true,
      result: { triggered: false, reason: 'already-running' },
    };
  }

  supersedeFailedHandoffsForNewRound({
    userId: input.userId,
    receptionSessionId: input.receptionSessionId,
    clientRequestId: input.streamClientRequestId,
  });
  const handoff = createHandoff({
    userId: input.userId,
    fromSessionId: input.receptionSessionId,
    fromRoleLayer: 'reception',
    toRoleLayer: 'pm1',
    clientRequestId: input.streamClientRequestId,
    payload: {
      ...(originalSourceIntent ? { sourceIntent: originalSourceIntent } : {}),
      rewrittenIntent,
      recommendedRole: 'planner',
      recommendedNextStep: originalGoal
        ? '按原任务目标继续推进；读取已有 spec/plan/tasks 产物，不要重新规划已完成的部分。'
        : '读取已有 spec/plan/tasks 产物，续接未完成任务，不要重新规划已完成的部分。',
      teamWorkspaceId: input.teamWorkspaceId,
      isResume: true,
      resumeRootSessionId: rootSessionId,
      ...(originalGoal ? { resumeGoal: originalGoal } : {}),
      ...(reuseWorkspaceArtifacts ? { reuseWorkspaceArtifacts: true } : {}),
    },
  });

  publishHandoffEvent({
    type: 'handoff.created',
    record: handoff,
    payload: {
      orchestrator: 'reception-resume',
      ...(originalSourceIntent ? { sourceIntent: originalSourceIntent } : {}),
      rewrittenIntent: '续接上次未完成任务',
    },
  });

  setSubstate({
    sessionId: input.receptionSessionId,
    substate: SUBSTATES_RECEPTION.AWAITING_DOWNSTREAM,
    userId: input.userId,
    roleLayer: 'reception',
  });

  publishTeamEvent({
    type: 'session.inbound.submitted',
    sessionId: input.receptionSessionId,
    taskId: handoff.id,
    layer: 'reception',
    timestamp: Date.now(),
    userId: input.userId,
    payload: {
      messageType: 'user_input',
      orchestratedHandoffId: handoff.id,
      rewrittenIntent: '续接上次未完成任务',
      recommendedRole: 'planner',
      recommendedNextStep: '续接未完成任务',
      isResume: true,
    },
  });

  if (input.persistAck) {
    const taskCount = resumeContext.incompleteTasks.length;
    const handoffCount = resumeContext.activeHandoffs.length;
    writeAck(
      input.userId,
      input.receptionSessionId,
      [
        '收到，续接上次未完成的工作。',
        '',
        `**当前状态**：${taskCount} 个未完成任务，${handoffCount} 个活跃交接`,
        '',
        ...(incompleteTaskSummary
          ? [
              '**未完成任务**：',
              incompleteTaskSummary,
              ...(resumeContext.incompleteTasks.length > 5
                ? [`- 另有 ${resumeContext.incompleteTasks.length - 5} 个未完成任务已省略。`]
                : []),
            ]
          : originalGoal
            ? [`**原任务目标**：${originalGoal}`]
            : ['**未完成任务**：', '（暂无任务图记录）']),
        '',
        `_续接记录：handoff \`${handoff.id.slice(0, 8)}\`_`,
      ].join('\n'),
    );
  }

  return {
    handled: true,
    result: {
      triggered: true,
      handoffId: handoff.id,
      rewrittenIntent: '续接上次未完成任务',
      recommendedRole: 'planner',
      recommendedNextStep: '续接未完成任务',
    },
  };
}

function hasRecoverableWork(context: TeamResumeContext): boolean {
  return context.incompleteTasks.length > 0 || context.activeHandoffs.length > 0;
}

function taskStatusLabel(status: string): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'blocked':
      return '阻塞';
    case 'pending':
      return '待执行';
    case 'failed':
      return '失败待管控';
    default:
      return status;
  }
}
