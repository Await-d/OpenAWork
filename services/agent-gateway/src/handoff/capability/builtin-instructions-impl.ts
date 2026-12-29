/**
 * 260518 · 五层各自的内置指令实现
 *
 * 每个指令调用 registerInstruction 注册到中央注册表。
 *
 * 设计原则：
 *   - 指令是"代码端能力"的薄包装：handler 调 createHandoff / submitInboundMessage / setSubstate
 *     等已有函数。layer-capabilities guard 自动接管层级强制。
 *   - 指令的 schema 必须与对应数据库 / 函数签名对齐，避免 LLM 输出无法落库。
 *   - 错误返回 { ok: false, errorCode, message } 给 LLM 自我纠正（软拒绝）。
 */

import { z } from 'zod';
import {
  registerInstruction,
  type InstructionContext,
  type InstructionResult,
} from './builtin-instructions.js';
import {
  cancelSupersededFailedHandoffs,
  createHandoff,
  getHandoff,
  resolveSessionTurnClientRequestId,
} from '../store/handoff-store.js';
import { submitInboundMessage } from '../store/inbound-store.js';
import { setSubstate } from '../store/substate-store.js';
import { sqliteRun, sqliteGet } from '../../infra/db.js';
import { randomUUID } from 'node:crypto';
import { publishHandoffEvent, publishTeamEvent } from '../bus/team-events-bus.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { writeTeamArtifactWorkspaceFile } from '../runner/artifact-workspace-files.js';
import { getSessionWorkingDirectory } from '../../workspace/workspace-safety.js';
import { verifyExecutionChecklist } from './execution-verification.js';
import {
  extractComparablePathsFromText,
  inferTaskProfile,
  TOOLSET_CATEGORIES,
} from './dispatch-package.js';
import {
  findOutOfScopePaths,
  normalizeExecutionResult,
  normalizeReviewVerdict,
  submitExecutionResultSchema,
  submitReviewReportSchema,
  SUBMIT_EXECUTION_RESULT_PROTOCOL,
  SUBMIT_REVIEW_REPORT_PROTOCOL,
} from './completion-protocol-contract.js';

/**
 * 指令写入的回合键解析：会话自身的真实回合键优先，其次活跃父 handoff 继承。
 * 子层（pm1/pm2/executor/reviewer）内部运行的 stream 请求键是重放幂等键
 * （`handoff:` / `pm1:` / `pm2:`），由 `resolveSessionTurnClientRequestId`
 * 识别后继续继承父回合；用户直接向子会话发消息时传入的是用户回合键，直接采用。
 */
function resolveInstructionTurnClientRequestId(ctx: InstructionContext): string | null {
  return resolveSessionTurnClientRequestId(ctx.sessionId, ctx.clientRequestId);
}

/**
 * 读会话 metadata 里的 teamWorkspaceId：模型调用 `route_to_orchestrate` 时经常
 * 省略可选参数 `teamWorkspaceId`，不回填会让 handoff payload 与下游链一直为 null。
 * 读取失败只降级为 null（不阻断派发）。
 */
function readSessionTeamWorkspaceId(sessionId: string, userId: string): string | null {
  try {
    const row = sqliteGet<{ metadata_json: string | null }>(
      'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
      [sessionId, userId],
    );
    if (!row?.metadata_json) return null;
    const parsed = JSON.parse(row.metadata_json) as Record<string, unknown>;
    const value = parsed['teamWorkspaceId'];
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  } catch (err) {
    logGatewayWarn(
      `[route_to_orchestrate] 读取会话 teamWorkspaceId 失败：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

/** `route_to_orchestrate` 的用户可见接管确认（与旧 reception-orchestrator 的 ack 同口径）。 */
function buildRouteToOrchestrateAck(input: {
  rewrittenIntent: string;
  recommendedRole: string;
  handoffId: string;
}): string {
  return [
    '已收到你的需求，团队开始接管。',
    '',
    `**改写后的意图**：${input.rewrittenIntent}`,
    `**推荐起点角色**：${input.recommendedRole}`,
    '**下一步**：PM1 规划层正在整理 spec / plan / tasks，完成后会自动转交 PM2 管控层安排执行。',
    '',
    `_派发记录：handoff \`${input.handoffId.slice(0, 8)}\`_`,
  ].join('\n');
}

// ─── b: reception 层指令 ────────────────────────────────────────────────────

/**
 * route_to_orchestrate: b 层把用户意图转换为 handoff(reception → pm1)。
 * 取代直接调 createHandoff，让 LLM 通过结构化指令派发。
 */
registerInstruction({
  name: 'route_to_orchestrate',
  ownerLayer: 'reception',
  terminal: true,
  description:
    '把用户的原始意图转交给 PM1 任务规划层（c）。用于复杂任务（开发/修复/重构等）。' +
    '调用前请确认用户意图清晰；模糊请求应先用 request_user_input 追问。',
  schema: z.object({
    sourceIntent: z.string().min(1).describe('用户原始自然语言意图'),
    rewrittenIntent: z.string().min(1).describe('改写后的结构化意图'),
    recommendedRole: z.enum(['planner', 'researcher', 'executor', 'reviewer']).optional(),
    teamWorkspaceId: z.string().nullable().optional(),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    const clientRequestId = resolveInstructionTurnClientRequestId(ctx);
    // 新一轮 reception→pm1 派发前，作废旧回合遗留的 failed handoff（保留失败原因），
    // 避免旧失败长期计入 runtime health 或被 remediation 按旧 payload 误重派。
    try {
      const supersededIds = cancelSupersededFailedHandoffs({
        userId: ctx.userId,
        rootSessionId: ctx.sessionId,
        exceptClientRequestId: clientRequestId,
      });
      for (const supersededId of supersededIds) {
        const record = getHandoff({ userId: ctx.userId, handoffId: supersededId });
        if (record) {
          publishHandoffEvent({
            type: 'handoff.cancelled',
            record,
            payload: { reason: 'superseded-by-new-round' },
          });
        }
      }
    } catch (err) {
      logGatewayWarn(
        `[route_to_orchestrate] 清理上一轮 failed handoff 失败：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const recommendedRole = args.recommendedRole ?? 'planner';
    const explicitTeamWorkspaceId =
      typeof args.teamWorkspaceId === 'string' && args.teamWorkspaceId.trim().length > 0
        ? args.teamWorkspaceId.trim()
        : null;
    const teamWorkspaceId =
      explicitTeamWorkspaceId ?? readSessionTeamWorkspaceId(ctx.sessionId, ctx.userId);
    const handoff = createHandoff({
      userId: ctx.userId,
      fromSessionId: ctx.sessionId,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      clientRequestId,
      payload: {
        sourceIntent: args.sourceIntent,
        rewrittenIntent: args.rewrittenIntent,
        recommendedRole,
        teamWorkspaceId,
      },
    });
    publishHandoffEvent({
      type: 'handoff.created',
      record: handoff,
      payload: { orchestrator: 'instruction:route_to_orchestrate' },
    });
    // 终结指令执行成功后本轮不再回到模型（stream 直接收尾），若这里不落消息，
    // 主会话在用户选完选项后会完全静默、看起来像卡死。按 handoff id 幂等写入，
    // 重放不会重复；写失败只 warn，绝不回滚已创建的 handoff。
    try {
      const { appendSessionMessageV2, getSessionMessageByRequestId } =
        await import('../../message/message-v2-adapter.js');
      const ackRequestId = `handoff:${handoff.id}:reception-ack`;
      const existing = getSessionMessageByRequestId({
        sessionId: ctx.sessionId,
        userId: ctx.userId,
        clientRequestId: ackRequestId,
        role: 'assistant',
      });
      if (!existing) {
        appendSessionMessageV2({
          sessionId: ctx.sessionId,
          userId: ctx.userId,
          role: 'assistant',
          agentId: 'interaction-agent',
          clientRequestId: ackRequestId,
          content: [
            {
              type: 'text',
              text: buildRouteToOrchestrateAck({
                rewrittenIntent: args.rewrittenIntent,
                recommendedRole,
                handoffId: handoff.id,
              }),
            },
          ],
        });
      }
    } catch (ackErr) {
      logGatewayWarn(
        `[route_to_orchestrate] 写接管确认消息失败：${
          ackErr instanceof Error ? ackErr.message : String(ackErr)
        }`,
      );
    }
    return {
      ok: true,
      message: `已派发到 PM1（handoff=${handoff.id.slice(0, 8)}）`,
      data: { handoffId: handoff.id },
    };
  },
});

/**
 * reply_direct: b 层直接回复用户（不派发下游）。LLM 应用于简单问答 / 闲聊。
 */
registerInstruction({
  name: 'reply_direct',
  ownerLayer: 'reception',
  terminal: true,
  description: '直接回答用户的简单问题，不需要派发给团队下游。仅用于知识查询、闲聊、状态汇报。',
  schema: z.object({
    text: z.string().min(1).max(4000).describe('给用户的回答内容（Markdown）'),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    // 通过普通消息流写回；reception layer 直答模式
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    appendSessionMessageV2({
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: args.text }],
    });
    return {
      ok: true,
      message: '已直接回复用户。',
    };
  },
});

/**
 * request_user_input: b 层向用户追问（意图不清时）。
 */
registerInstruction({
  name: 'request_user_input',
  ownerLayer: 'reception',
  terminal: true,
  description: '当用户意图模糊时向用户追问。用具体问题缩小理解范围。',
  schema: z.object({
    question: z.string().min(1).max(2000).describe('需要用户回答的问题'),
    options: z.array(z.string()).optional().describe('可选项列表（如有）'),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const optionsBlock =
      args.options && args.options.length > 0
        ? `\n\n可选项：\n${args.options.map((o, i) => `${i + 1}. ${o}`).join('\n')}`
        : '';
    appendSessionMessageV2({
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: `${args.question}${optionsBlock}` }],
    });
    return { ok: true, message: '已向用户追问。' };
  },
});

/**
 * cancel_downstream: b 层取消某个下游 handoff（并级联取消其整棵下游子树）。
 * 通过 cancelTeamRuntimeTree 取消子树所有未终止 handoff + 注入 cancel_signal，
 * team-stream-control gate 会在下个 round 边界中止正在跑的 LLM 流。
 */
registerInstruction({
  name: 'cancel_downstream',
  ownerLayer: 'reception',
  description: '取消某个正在跑的下游任务（含其派生的所有子任务）。LLM 在用户明确要求取消时调用。',
  schema: z.object({
    handoffId: z.string().min(1).describe('要取消的 handoff id'),
    reason: z.string().min(1).max(500).describe('取消原因（写入 audit log）'),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    // 找到 handoff 的 to_session
    const handoff = sqliteGet<{ to_session_id: string | null; user_id: string }>(
      `SELECT to_session_id, user_id FROM handoff_records WHERE id = ? LIMIT 1`,
      [args.handoffId],
    );
    if (!handoff || handoff.user_id !== ctx.userId) {
      return {
        ok: false,
        errorCode: 'handoff-not-found',
        message: 'handoff 不存在或不属于当前用户。',
      };
    }
    if (!handoff.to_session_id) {
      return {
        ok: false,
        errorCode: 'no-target-session',
        message: 'handoff 尚未 claim，没有目标 session。',
      };
    }

    const { cancelHandoff } = await import('../store/handoff-store.js');
    const { cancelTeamRuntimeTree } = await import('../../team/team-runtime-control-store.js');

    // 1. 取消目标 handoff 本身（状态翻到 cancelled）。
    cancelHandoff({ userId: ctx.userId, handoffId: args.handoffId });

    // 2. 级联取消下游子树（rooted at 目标 handoff 的 to_session）的所有未终止 handoff。
    let cancelledCount = 0;
    const tree = cancelTeamRuntimeTree({
      rootSessionId: handoff.to_session_id,
      userId: ctx.userId,
    });
    if (tree) {
      cancelledCount = tree.cancelledHandoffIds.length;
      // 3. 给子树每个 session 注入 cancel_signal + 停流 + 置 substate。
      const { stopAllInFlightStreamRequestsForSession } =
        await import('../../routes/stream-cancellation.js');
      for (const sessionId of tree.treeSessionIds) {
        try {
          submitInboundMessage({
            userId: ctx.userId,
            toSessionId: sessionId,
            fromRoleLayer: 'system',
            messageType: 'cancel_signal',
            payload: { reason: args.reason, handoffId: args.handoffId, requestedBy: 'reception' },
          });
        } catch (err) {
          logGatewayWarn(
            `[cancel_downstream] cancel_signal 注入失败（${sessionId}）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
        try {
          await stopAllInFlightStreamRequestsForSession({ sessionId, userId: ctx.userId });
        } catch (err) {
          logGatewayWarn(
            `[cancel_downstream] 停流失败（${sessionId}）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
        try {
          setSubstate({ sessionId, substate: 'cancelled', userId: ctx.userId });
        } catch (err) {
          logGatewayWarn(
            `[cancel_downstream] setSubstate('cancelled') 失败（${sessionId}）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else {
      // 子树解析失败（极少见）：至少给直接目标 session 发 cancel_signal 兜底。
      submitInboundMessage({
        userId: ctx.userId,
        toSessionId: handoff.to_session_id,
        fromRoleLayer: 'system',
        messageType: 'cancel_signal',
        payload: { reason: args.reason, handoffId: args.handoffId, requestedBy: 'reception' },
      });
    }

    // 审计：取消是跨层的重要写操作，记录到 team_audit_logs 以便回溯（谁、取消了
    // 哪个 handoff、级联了多少、为什么）。走规范的 logTeamAudit（含保留裁剪 +
    // actor 字段），不直接拼 SQL，避免列漂移与表无界膨胀。失败不阻塞主流程。
    try {
      const { logTeamAudit } = await import('../../team/team-audit-store.js');
      logTeamAudit({
        action: 'handoff_control',
        actorUserId: ctx.userId,
        clientRequestId: resolveInstructionTurnClientRequestId(ctx),
        entityType: 'handoff',
        entityId: args.handoffId,
        sessionId: ctx.sessionId,
        summary: `cancel_downstream: ${args.handoffId.slice(0, 8)} 及下游 ${cancelledCount} 个`,
        detail: JSON.stringify({
          action: 'cancel',
          handoffId: args.handoffId,
          cascadeCancelledCount: cancelledCount,
          reason: args.reason,
          requestedBy: 'reception',
          callerSessionId: ctx.sessionId,
        }),
        userId: ctx.userId,
      });
    } catch (err) {
      logGatewayWarn(
        `[cancel_downstream] 审计日志写入失败（不阻塞）：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      ok: true,
      message: `已取消 handoff ${args.handoffId.slice(0, 8)} 及其下游子任务（共 ${cancelledCount} 个）。`,
      data: { cancelledCount },
    };
  },
});

/**
 * push_notification: b 层向用户推送任务进度通知（构思 §3B.3 推送模式）。
 */
registerInstruction({
  name: 'push_notification',
  ownerLayer: 'reception',
  description:
    '主动向用户推送任务进度（如"plan 已就绪"、"e/f/g 全部完成"）。仅用于汇报，不阻塞用户。',
  schema: z.object({
    text: z.string().min(1).max(2000).describe('推送内容（Markdown）'),
    priority: z.enum(['blocking', 'info', 'silent']).default('info'),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const prefix = args.priority === 'blocking' ? '🔴 ' : args.priority === 'info' ? '🟡 ' : '🟢 ';
    appendSessionMessageV2({
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text: `${prefix}${args.text}` }],
    });
    return { ok: true, message: '已推送通知。' };
  },
});

// ─── c: pm1 层指令 ─────────────────────────────────────────────────────────

/**
 * submit_artifact: c 层提交 spec/plan/tasks 产物。
 */
registerInstruction({
  name: 'submit_artifact',
  ownerLayer: 'pm1',
  description:
    '提交 spec / plan / tasks 产物到 artifacts 表。phase 必须是 spec / plan / tasks 之一。',
  schema: z.object({
    phase: z.enum(['spec', 'plan', 'tasks']).describe('产物阶段'),
    title: z.string().min(1).max(200),
    content: z.string().min(1).max(64000).describe('Markdown 内容'),
    parentArtifactId: z
      .string()
      .nullable()
      .optional()
      .describe('父 artifact id（plan 依赖 spec、tasks 依赖 plan）'),
    teamWorkspaceId: z.string().nullable().optional(),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    const id = randomUUID();
    sqliteRun(
      `INSERT INTO artifacts (
         id, session_id, user_id, type, title, content, version,
         phase, team_workspace_id, parent_artifact_id
       ) VALUES (?, ?, ?, 'markdown', ?, ?, 1, ?, ?, ?)`,
      [
        id,
        ctx.sessionId,
        ctx.userId,
        args.title,
        args.content,
        args.phase,
        args.teamWorkspaceId ?? null,
        args.parentArtifactId ?? null,
      ],
    );
    writeTeamArtifactWorkspaceFile({
      sessionId: ctx.sessionId,
      phase: args.phase,
      content: args.content,
    });
    return {
      ok: true,
      message: `已提交 ${args.phase} artifact (id=${id.slice(0, 8)})`,
      data: { artifactId: id, phase: args.phase },
    };
  },
});

/**
 * request_clarification: c 层向用户请求澄清。注入 escalation_request 到 reception。
 */
registerInstruction({
  name: 'request_clarification',
  ownerLayer: 'pm1',
  description: '当 spec 中存在模糊需求时，向用户请求澄清。问题列表会被推到 b 接待层。',
  schema: z.object({
    questions: z
      .array(
        z.object({
          id: z.string().describe('问题唯一 id'),
          question: z.string().min(1).describe('问题正文'),
          context: z.string().optional().describe('问题相关的上下文'),
        }),
      )
      .min(1)
      .max(20),
    fromSessionId: z.string().describe('当前 c session 的 from_session_id（reception session）'),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    submitInboundMessage({
      userId: ctx.userId,
      toSessionId: args.fromSessionId,
      fromRoleLayer: 'pm1',
      messageType: 'escalation_request',
      payload: {
        fromLayer: 'pm1',
        fromSessionId: ctx.sessionId,
        ...(ctx.handoffId ? { handoffId: ctx.handoffId } : {}),
        reason: 'needs_clarification',
        questions: args.questions,
      },
    });
    return {
      ok: true,
      message: `已向接待层推送 ${args.questions.length} 个澄清问题。`,
    };
  },
});

// ─── d: pm2 层指令 ─────────────────────────────────────────────────────────

/**
 * PM2 LLM 直接通过 `dispatch_package` 工具派发时，把子 handoff 记入当前运行中的
 * PM2 handoff result_json.dispatchedHandoffIds，确保质量评审 reconciler 能等待
 * 全部子任务并触发评审（否则手工派发路径的 children 对 reconciler 不可见）。
 */
function trackPm2ManualDispatchChild(input: {
  userId: string;
  pm2SessionId: string;
  childHandoffId: string;
}): void {
  const row = sqliteGet<{ id: string; result_json: string | null }>(
    `SELECT id, result_json FROM handoff_records
      WHERE user_id = ? AND to_session_id = ? AND to_role_layer = 'pm2' AND state = 'running'
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    [input.userId, input.pm2SessionId],
  );
  if (!row) return;
  let parsed: Record<string, unknown> = {};
  if (row.result_json) {
    try {
      const value = JSON.parse(row.result_json) as unknown;
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
  }
  const existing = Array.isArray(parsed['dispatchedHandoffIds'])
    ? parsed['dispatchedHandoffIds'].filter((value): value is string => typeof value === 'string')
    : [];
  const dispatchedHandoffIds = existing.includes(input.childHandoffId)
    ? existing
    : [...existing, input.childHandoffId];
  parsed['dispatchedHandoffIds'] = dispatchedHandoffIds;
  parsed['dispatchedCount'] = dispatchedHandoffIds.length;
  parsed['packageCount'] = Math.max(
    typeof parsed['packageCount'] === 'number' ? parsed['packageCount'] : 0,
    dispatchedHandoffIds.length,
  );
  parsed['qualityReviewPending'] = true;
  // 标记该 PM2 链路来自手工 dispatch_package，质量评审前需要补派独立 reviewer 兜底。
  parsed['independentReviewRequired'] = true;
  sqliteRun(
    `UPDATE handoff_records SET result_json = ?, updated_at = datetime('now')
      WHERE id = ? AND state = 'running'`,
    [JSON.stringify(parsed), row.id],
  );
}

/**
 * dispatch_package: d 层为单个任务创建 d→executor / d→reviewer handoff。
 */
registerInstruction({
  name: 'dispatch_package',
  ownerLayer: 'pm2',
  description:
    '为单个任务创建派发包，指定 goal / context / 工具集 / 目标角色（executor 或 reviewer）。' +
    '调用前应已通过 constitution_check。',
  schema: z.object({
    goal: z.string().min(1).max(2000),
    context: z.string().max(8000).default(''),
    role: z.enum(['executor', 'reviewer']),
    toolsets: z.array(z.enum(TOOLSET_CATEGORIES)).min(1),
    taskId: z.string().describe('tasks.md 中的任务 id（如 T001）'),
    parallel: z.boolean().default(false),
    ownedPaths: z
      .array(z.string().min(1).max(400))
      .max(20)
      .optional()
      .describe('该任务明确负责的文件 / 模块路径；不传则从 goal 自动提取'),
    artifactRefs: z
      .object({
        specId: z.string().optional(),
        planId: z.string().optional(),
        tasksId: z.string().optional(),
      })
      .optional(),
    dependsOn: z
      .array(z.string().trim().min(1).max(200))
      .max(50)
      .optional()
      .describe(
        '前序任务依赖的 handoffId（由本会话之前 dispatch_package 调用的返回 data.handoffId 获得）；' +
          '依赖未完成时该子任务会被 watcher 暂缓，依赖失败/取消时子任务直接失败',
      ),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    const ownedPaths = args.ownedPaths ?? extractComparablePathsFromText(args.goal);
    const dependencyHandoffIds = Array.from(new Set(args.dependsOn ?? []));
    const handoff = createHandoff({
      userId: ctx.userId,
      fromSessionId: ctx.sessionId,
      fromRoleLayer: 'pm2',
      toRoleLayer: args.role,
      payload: {
        goal: args.goal,
        context: args.context,
        toolsets: args.toolsets,
        role: args.role,
        artifactRefs: args.artifactRefs ?? {},
        ownedPaths,
        taskProfile: inferTaskProfile({ title: args.goal, context: args.context }),
        taskMarkers: { taskId: args.taskId, parallel: args.parallel },
        // dependsOn → payload.dependencyHandoffIds（watcher 依赖门消费的字段）。
        // 依赖的 handoffId 由 PM2 在之前 dispatch_package 的返回 data.handoffId 里拿到；
        // 未知 ID 由 watcher 判 dependency-missing，这里不做存在性过滤（避免静默放行）。
        ...(dependencyHandoffIds.length > 0 ? { dependencyHandoffIds } : {}),
      },
    });
    trackPm2ManualDispatchChild({
      userId: ctx.userId,
      pm2SessionId: ctx.sessionId,
      childHandoffId: handoff.id,
    });
    publishHandoffEvent({
      type: 'handoff.created',
      record: handoff,
      payload: { orchestrator: 'instruction:dispatch_package', taskId: args.taskId },
    });
    return {
      ok: true,
      message: `已派发任务 ${args.taskId} 给 ${args.role}（handoff=${handoff.id.slice(0, 8)}）`,
      data: { handoffId: handoff.id, taskId: args.taskId },
    };
  },
});

/**
 * constitution_check: d 层结果记录（实际 LLM 调用在 pm2-runner 内部已处理）。
 * 这个指令让 LLM 主动声明检查结果并写入 audit log。
 */
registerInstruction({
  name: 'constitution_check',
  ownerLayer: 'pm2',
  description:
    '声明 Constitution Check 的结果（pass / fail）并附违反条款列表。失败应触发 escalate_to_user。',
  schema: z.object({
    pass: z.boolean(),
    violations: z.array(z.string()).default([]),
    planArtifactId: z.string().describe('被检查的 plan artifact id'),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    const violations = args.violations ?? [];
    sqliteRun(
      `INSERT INTO team_audit_logs (
         user_id,
         action,
         entity_type,
         entity_id,
         session_id,
         summary,
         detail,
         client_request_id,
         created_at
       )
       VALUES (?, 'constitution_check', 'artifact', ?, ?, ?, ?, ?, datetime('now'))`,
      [
        ctx.userId,
        args.planArtifactId,
        ctx.sessionId,
        `Constitution Check: ${args.pass ? 'PASS' : 'FAIL'} (${violations.length} 违反)`,
        JSON.stringify({ pass: args.pass, violations, sessionId: ctx.sessionId }),
        resolveInstructionTurnClientRequestId(ctx),
      ],
    );
    return {
      ok: true,
      message: args.pass
        ? '已记录 Constitution Check 通过。'
        : `已记录 Constitution Check 失败：${violations.length} 项违反。`,
      data: { pass: args.pass, violationCount: violations.length },
    };
  },
});

/**
 * escalate_to_user: d 层升级到用户（escape hatch #1，跨层送 escalation_request 到 reception）。
 */
registerInstruction({
  name: 'escalate_to_user',
  ownerLayer: 'pm2',
  description: '当 Constitution Check 失败、review 反复失败、或遇到无法决策的情况时，升级到用户。',
  schema: z.object({
    reason: z.string().min(1).max(500),
    context: z.string().max(4000).optional(),
    fromSessionId: z.string().describe('当前 d session 的 from_session_id（pm1 session）'),
    receptionSessionId: z.string().describe('最终目标 reception session id（用户对话所在）'),
    suggestedActions: z.array(z.object({ label: z.string(), action: z.string() })).default([]),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    submitInboundMessage({
      userId: ctx.userId,
      toSessionId: args.receptionSessionId,
      fromRoleLayer: 'pm2',
      messageType: 'escalation_request',
      payload: {
        fromLayer: 'pm2',
        fromSessionId: ctx.sessionId,
        ...(ctx.handoffId ? { handoffId: ctx.handoffId } : {}),
        pm1SessionId: args.fromSessionId,
        reason: args.reason,
        context: args.context ?? '',
        suggestedActions: args.suggestedActions,
      },
    });
    return { ok: true, message: '已升级到用户。' };
  },
});

/**
 * quality_review: d 层在 e/f/g 全部完成后做综合质量评审（声明结果）。
 */
registerInstruction({
  name: 'quality_review',
  ownerLayer: 'pm2',
  description: '所有 executor/reviewer 完成后，声明综合质量评审结果。',
  schema: z.object({
    passCount: z.number().int().nonnegative(),
    failCount: z.number().int().nonnegative(),
    summary: z.string().min(1).max(4000),
    decision: z.enum(['accept', 'request_retry', 'escalate']),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    sqliteRun(
      `INSERT INTO team_audit_logs (
         user_id,
         action,
         entity_type,
         entity_id,
         session_id,
         summary,
         detail,
         created_at
       )
       VALUES (?, 'quality_review', 'session', ?, ?, ?, ?, datetime('now'))`,
      [
        ctx.userId,
        ctx.sessionId,
        ctx.sessionId,
        `Quality review: ${args.decision} (${args.passCount} pass / ${args.failCount} fail)`,
        JSON.stringify(args),
      ],
    );
    return {
      ok: true,
      message: `已记录质量评审：${args.decision}`,
      data: { decision: args.decision },
    };
  },
});

// ─── e/f/g: executor / reviewer 共享指令 ────────────────────────────────────

/**
 * report_progress: 执行层向 b 层推送进度（escape hatch #2）。
 */
function makeReportProgress(ownerLayer: 'executor' | 'reviewer'): void {
  registerInstruction({
    name: 'report_progress',
    ownerLayer,
    description:
      '向 b 接待层推送进度更新（仅 substate + 简短描述，不携带业务上下文）。' +
      '用于"3/8 task 完成"这类汇报。',
    schema: z.object({
      receptionSessionId: z.string().describe('最终接待 session id'),
      progressText: z.string().min(1).max(500),
      percent: z.number().min(0).max(100).optional(),
    }),
    handler: async (ctx, args): Promise<InstructionResult> => {
      submitInboundMessage({
        userId: ctx.userId,
        toSessionId: args.receptionSessionId,
        fromRoleLayer: ownerLayer,
        messageType: 'progress_report',
        payload: {
          fromLayer: ownerLayer,
          fromSessionId: ctx.sessionId,
          ...(ctx.handoffId ? { handoffId: ctx.handoffId } : {}),
          progressText: args.progressText,
          ...(args.percent !== undefined ? { percent: args.percent } : {}),
        },
      });
      return { ok: true, message: '已推送进度。' };
    },
  });
}

/**
 * mark_completed: 执行层 / 评审层 / pm1 / pm2 自我标记完成。
 * 实际 completeHandoff 由 watcher 兜底；这里写 substate + 自报进度。
 */
function makeMarkCompleted(ownerLayer: 'pm1' | 'pm2' | 'executor' | 'reviewer'): void {
  registerInstruction({
    name: 'mark_completed',
    ownerLayer,
    description:
      '声明本次工作已完成。layer 终态 substate=completed。watcher 会自动 completeHandoff。',
    schema: z.object({
      summary: z.string().max(2000).optional().describe('完成摘要'),
    }),
    handler: async (ctx, args): Promise<InstructionResult> => {
      setSubstate({
        sessionId: ctx.sessionId,
        substate: 'completed',
        userId: ctx.userId,
        roleLayer: ownerLayer,
      });
      if (args.summary && args.summary.length > 0) {
        publishTeamEvent({
          type: 'session.substate.changed',
          sessionId: ctx.sessionId,
          taskId: ctx.handoffId ?? ctx.sessionId,
          layer: ownerLayer,
          timestamp: Date.now(),
          userId: ctx.userId,
          payload: { substate: 'completed', summary: args.summary },
        });
      }
      return { ok: true, message: '已标记完成。' };
    },
  });
}

/**
 * mark_failed: 执行层 / 评审层 / pm1 / pm2 自我标记失败。
 */
function makeMarkFailed(ownerLayer: 'pm1' | 'pm2' | 'executor' | 'reviewer'): void {
  registerInstruction({
    name: 'mark_failed',
    ownerLayer,
    description: '声明本次工作失败。watcher catch 会自动 failHandoff + 写 audit log。',
    schema: z.object({
      reason: z.string().min(1).max(2000),
    }),
    handler: async (ctx, args): Promise<InstructionResult> => {
      setSubstate({
        sessionId: ctx.sessionId,
        substate: 'failed',
        userId: ctx.userId,
        roleLayer: ownerLayer,
      });
      // 抛错让上游 watcher catch 接管 failHandoff；这里只更新 substate
      // 不直接 throw 因为这会破坏 instruction 的"软拒绝"语义；返回 ok=true 让 LLM 知道已记录
      return {
        ok: true,
        message: `已标记失败：${args.reason}`,
        data: { reason: args.reason },
      };
    },
  });
}

/**
 * submit_patch: executor 提交代码 patch artifact（过程产物，不单独构成完成证据）。
 */
registerInstruction({
  name: 'submit_patch',
  ownerLayer: 'executor',
  description:
    'executor 提交一份代码 patch（结构化输出）作为 artifact。phase=patch 或 implementation。' +
    '注意：这只是过程产物；任务完成必须再调用 submit_execution_result。',
  schema: z.object({
    phase: z.enum(['patch', 'implementation']).default('patch'),
    title: z.string().min(1).max(200),
    content: z.string().min(1).max(128000),
    teamWorkspaceId: z.string().nullable().optional(),
  }),
  handler: async (ctx, args): Promise<InstructionResult> => {
    const id = randomUUID();
    sqliteRun(
      `INSERT INTO artifacts (
         id, session_id, user_id, type, title, content, version,
         phase, team_workspace_id, parent_artifact_id
       ) VALUES (?, ?, ?, 'markdown', ?, ?, 1, ?, ?, NULL)`,
      [
        id,
        ctx.sessionId,
        ctx.userId,
        args.title,
        args.content,
        args.phase,
        args.teamWorkspaceId ?? null,
      ],
    );
    return {
      ok: true,
      message: `已提交 ${args.phase} artifact (id=${id.slice(0, 8)})。完成任务请继续调用 submit_execution_result。`,
      data: { artifactId: id, phase: args.phase },
    };
  },
});

/**
 * submit_execution_result: executor 完成硬契约。
 * 写入 handoff result_json（protocol=submit_execution_result）+ implementation artifact。
 */
registerInstruction({
  name: 'submit_execution_result',
  ownerLayer: 'executor',
  description:
    '【必须】executor 提交结构化执行结果。没有调用本工具，runner 不会把任务视为合法完成。' +
    '优先提交 taskId、status、changedFiles、checklist（逐项 pass/fail/blocked + evidence）、summary、verification；' +
    '至少提供 summary 或 content 的简要总结，缺失的任务字段会从当前 handoff 归一化。' +
    '仅摘要不算验证。逐项提交 verificationRefs：非文档任务用 {terminalId,command} 引用本任务 bash 结果返回的 terminalId 与原命令；docs 任务是纯文档任务，不要运行测试/构建/启动服务，用 {toolCallId,path} 引用本轮成功且未截断的 read 结果即可。verified仅代表检查执行凭证由服务器核验，不是功能验收；不能自行声明。后台必须退出码0，运行中不算。',
  schema: submitExecutionResultSchema,
  handler: async (ctx, args): Promise<InstructionResult> => {
    const handoff = resolveActiveHandoffForSession(ctx.sessionId, ctx.userId, ctx.handoffId);
    if (!handoff) {
      return {
        ok: false,
        errorCode: 'handoff-not-found',
        message: '找不到当前 session 对应的运行中 handoff，无法写入执行结果。',
      };
    }

    const payload = parseJsonObject(handoff.payload_json);
    const taskProfileRaw = payload?.['taskProfile'];
    const isDocsTask =
      typeof taskProfileRaw === 'object' &&
      taskProfileRaw !== null &&
      !Array.isArray(taskProfileRaw) &&
      (taskProfileRaw as Record<string, unknown>)['kind'] === 'docs';
    const expectedTaskId = readTaskIdFromPayload(payload);
    if (args.taskId && expectedTaskId && expectedTaskId !== args.taskId) {
      return {
        ok: false,
        errorCode: 'task-id-mismatch',
        message: formatTaskIdMismatchMessage({
          expectedTaskId,
          actualTaskId: args.taskId,
          goal: readGoalFromPayload(payload),
        }),
      };
    }

    const normalized = normalizeExecutionResult(args, expectedTaskId ?? undefined);
    const { changedFiles, verification, status, summary, taskId, blockedReason } = normalized;
    const checklist = verifyExecutionChecklist(
      { userId: ctx.userId, sessionId: ctx.sessionId, handoffId: handoff.id },
      normalized.checklist,
    );
    const ownedPaths = readOwnedPathsFromPayload(payload);
    const workspaceRoot = getSessionWorkingDirectory(ctx.sessionId);
    const outOfScope = findOutOfScopePaths({
      changedFiles,
      ownedPaths,
      ...(workspaceRoot ? { workspaceRoot } : {}),
    });
    if (outOfScope.length > 0) {
      return {
        ok: false,
        errorCode: 'owned-paths-violation',
        message: formatOwnedPathsViolationMessage(outOfScope, ownedPaths),
        data: { outOfScope },
      };
    }

    if (status === 'completed') {
      const failed = checklist.filter((item) => item.status !== 'pass');
      if (failed.length > 0) {
        return {
          ok: false,
          errorCode: 'checklist-not-all-pass',
          message: `status=completed 时 checklist 不得含 fail/blocked：${failed
            .map((item) => item.id)
            .join(', ')}`,
        };
      }
    }

    if (status === 'blocked' && !blockedReason) {
      return {
        ok: false,
        errorCode: 'blocked-reason-required',
        message: 'status=blocked 时必须提供 blockedReason。',
      };
    }

    const failedItems = checklist
      .filter((item) => item.status === 'fail' || item.status === 'blocked')
      .map((item) => item.id);

    // 同一 handoff 的重复提交（典型场景：首次未核验被 execution-evidence-required
    // 打回后补证据重提）复用上一条 execution-result artifact 原地更新，而不是
    // 每提交一次就插一条同标题记录——否则 artifacts 列表里同一任务会出现多份
    // execution-result 副本。
    const artifactTitle = `execution-result:${taskId}`;
    const previousResult = parseJsonObject(handoff.result_json);
    const previousArtifactId =
      typeof previousResult?.['artifactId'] === 'string' ? previousResult['artifactId'] : null;
    const existingArtifact =
      previousArtifactId === null
        ? null
        : sqliteGet<{ id: string }>(
            `SELECT id FROM artifacts
              WHERE id = ? AND session_id = ? AND user_id = ?
                AND phase = 'implementation' AND title = ?
              LIMIT 1`,
            [previousArtifactId, ctx.sessionId, ctx.userId, artifactTitle],
          );
    const artifactId = existingArtifact?.id ?? randomUUID();
    const artifactBody = [
      `# Execution Result`,
      '',
      `**taskId**: ${taskId}`,
      `**status**: ${status}`,
      '',
      '## Summary',
      summary,
      '',
      '## Changed Files',
      ...(changedFiles.length > 0 ? changedFiles.map((file) => `- ${file}`) : ['- (none)']),
      '',
      '## Checklist',
      ...checklist.map(
        (item) =>
          `- [${item.status}] ${item.id}: ${item.evidence}（执行凭证${item.verified ? '已核验' : '未核验'}）`,
      ),
      '',
      '## Verification',
      ...(verification.length > 0 ? verification.map((step) => `- ${step}`) : ['- (none)']),
      ...(blockedReason ? ['', `## Blocked Reason`, blockedReason] : []),
    ].join('\n');
    const teamWorkspaceId =
      typeof payload?.['teamWorkspaceId'] === 'string' ? payload['teamWorkspaceId'] : null;

    if (existingArtifact) {
      sqliteRun(
        `UPDATE artifacts
            SET title = ?,
                content = ?,
                version = version + 1,
                team_workspace_id = ?,
                updated_at = datetime('now')
          WHERE id = ? AND session_id = ? AND user_id = ?`,
        [artifactTitle, artifactBody, teamWorkspaceId, artifactId, ctx.sessionId, ctx.userId],
      );
    } else {
      sqliteRun(
        `INSERT INTO artifacts (
           id, session_id, user_id, type, title, content, version,
           phase, team_workspace_id, parent_artifact_id
         ) VALUES (?, ?, ?, 'markdown', ?, ?, 1, 'implementation', ?, NULL)`,
        [artifactId, ctx.sessionId, ctx.userId, artifactTitle, artifactBody, teamWorkspaceId],
      );
    }

    const resultJson = {
      protocol: SUBMIT_EXECUTION_RESULT_PROTOCOL,
      role: 'executor',
      taskId,
      status,
      changedFiles,
      checklist,
      failedItems,
      summary,
      verification,
      blockedReason: blockedReason ?? null,
      artifactId,
      submittedAt: new Date().toISOString(),
    };
    sqliteRun(
      `UPDATE handoff_records
          SET result_json = ?,
              updated_at = datetime('now')
        WHERE id = ?`,
      [JSON.stringify(resultJson), handoff.id],
    );

    setSubstate({
      sessionId: ctx.sessionId,
      substate:
        status === 'completed'
          ? checklist.some((item) => item.verified)
            ? 'completed'
            : 'implementing'
          : 'failed',
      userId: ctx.userId,
      roleLayer: 'executor',
    });

    if (status === 'completed' && !checklist.some((item) => item.verified)) {
      const evidenceHint = isDocsTask
        ? '文档任务无需运行测试/构建或启动服务：请将本轮成功且未截断的 read 结果以 {toolCallId, path} 写入 checklist.verificationRefs 后再次提交；只有验收明确要求实测命令时才引用 terminalId 和原命令。不要结束回合或自行填写 verified。'
        : '请执行本任务检查并在checklist.verificationRefs中引用真实terminalId和原命令，再次提交；不要结束回合或自行填写verified。';
      return {
        ok: false,
        errorCode: 'execution-evidence-required',
        message: `自报结果已保存为未核验记录，尚未验收。${evidenceHint}`,
        data: { handoffId: handoff.id, artifactId, verified: false, verificationRequired: true },
      };
    }
    return {
      ok: true,
      message: `已提交执行结果 protocol=${SUBMIT_EXECUTION_RESULT_PROTOCOL} status=${status} failedItems=${failedItems.length}`,
      data: {
        handoffId: handoff.id,
        artifactId,
        protocol: SUBMIT_EXECUTION_RESULT_PROTOCOL,
        failedItems,
      },
    };
  },
});

/**
 * submit_review: reviewer 提交结构化评审报告（硬契约）。
 * 兼容旧 decision/title/content；推荐提供 verdict + items。
 */
registerInstruction({
  name: 'submit_review',
  ownerLayer: 'reviewer',
  description:
    '【必须】reviewer 提交评审结果。优先提供 verdict + items（checklist 级 pass/fail）；' +
    '若无法完整填写，至少提供 overallReason 或 content 的简要结论，系统会归一化后交给校验层检查。',
  schema: submitReviewReportSchema,
  handler: async (ctx, args): Promise<InstructionResult> => {
    const handoff = resolveActiveHandoffForSession(ctx.sessionId, ctx.userId, ctx.handoffId);
    if (!handoff) {
      return {
        ok: false,
        errorCode: 'handoff-not-found',
        message: '找不到当前 session 对应的运行中 handoff，无法写入评审结果。',
      };
    }

    const payload = parseJsonObject(handoff.payload_json);
    const expectedTaskId = readTaskIdFromPayload(payload);
    const taskId = args.taskId ?? expectedTaskId ?? 'unknown';
    if (args.taskId && expectedTaskId && args.taskId !== expectedTaskId) {
      return {
        ok: false,
        errorCode: 'task-id-mismatch',
        message: formatTaskIdMismatchMessage({
          expectedTaskId,
          actualTaskId: args.taskId,
          goal: readGoalFromPayload(payload),
        }),
      };
    }

    const verdict = normalizeReviewVerdict(args);
    const items =
      args.items && args.items.length > 0
        ? args.items
        : [
            {
              id: taskId,
              status: verdict === 'pass' ? ('pass' as const) : ('fail' as const),
              reason: args.overallReason ?? args.content?.slice(0, 500),
            },
          ];
    const failedItems = items.filter((item) => item.status === 'fail').map((item) => item.id);

    if (verdict === 'pass' && failedItems.length > 0) {
      return {
        ok: false,
        errorCode: 'verdict-items-mismatch',
        message: `verdict/decision=pass 时 items 不得含 fail：${failedItems.join(', ')}`,
      };
    }

    const title = args.title ?? `review-report:${taskId}`;
    const content =
      args.content ??
      [
        `# Review Report`,
        '',
        `**taskId**: ${taskId}`,
        `**verdict**: ${verdict}`,
        '',
        '## Items',
        ...items.map(
          (item) =>
            `- [${item.status}] ${item.id}${item.reason ? `: ${item.reason}` : ''}${
              item.fileRefs?.length ? ` (${item.fileRefs.join(', ')})` : ''
            }`,
        ),
        ...(args.overallReason ? ['', '## Overall', args.overallReason] : []),
      ].join('\n');

    const artifactId = randomUUID();
    const teamWorkspaceId =
      args.teamWorkspaceId ??
      (typeof payload?.['teamWorkspaceId'] === 'string' ? payload['teamWorkspaceId'] : null);
    sqliteRun(
      `INSERT INTO artifacts (
         id, session_id, user_id, type, title, content, version,
         phase, team_workspace_id, parent_artifact_id
       ) VALUES (?, ?, ?, 'markdown', ?, ?, 1, 'review_report', ?, NULL)`,
      [artifactId, ctx.sessionId, ctx.userId, title, content, teamWorkspaceId],
    );
    writeTeamArtifactWorkspaceFile({
      sessionId: ctx.sessionId,
      phase: 'review_report',
      taskId,
      content,
    });

    const resultJson = {
      protocol: SUBMIT_REVIEW_REPORT_PROTOCOL,
      role: 'reviewer',
      taskId,
      verdict,
      decision: verdict,
      items,
      failedItems,
      overallReason: args.overallReason ?? null,
      summary: args.overallReason ?? content.slice(0, 500),
      artifactId,
      submittedAt: new Date().toISOString(),
    };
    sqliteRun(
      `UPDATE handoff_records
          SET result_json = ?,
              updated_at = datetime('now')
        WHERE id = ?`,
      [JSON.stringify(resultJson), handoff.id],
    );

    setSubstate({
      sessionId: ctx.sessionId,
      substate: 'completed',
      userId: ctx.userId,
      roleLayer: 'reviewer',
    });

    return {
      ok: true,
      message: `已提交评审报告 protocol=${SUBMIT_REVIEW_REPORT_PROTOCOL} verdict=${verdict} failedItems=${failedItems.length}`,
      data: {
        handoffId: handoff.id,
        artifactId,
        protocol: SUBMIT_REVIEW_REPORT_PROTOCOL,
        verdict,
        failedItems,
      },
    };
  },
});

// ─── helpers ────────────────────────────────────────────────────────────────

function resolveActiveHandoffForSession(
  sessionId: string,
  userId: string,
  handoffId?: string,
): { id: string; payload_json: string | null; result_json: string | null } | null {
  if (handoffId) {
    const byId = sqliteGet<{ id: string; payload_json: string | null; result_json: string | null }>(
      `SELECT id, payload_json, result_json FROM handoff_records
        WHERE id = ? AND user_id = ?
        LIMIT 1`,
      [handoffId, userId],
    );
    if (byId) return byId;
  }
  return (
    sqliteGet<{ id: string; payload_json: string | null; result_json: string | null }>(
      `SELECT id, payload_json, result_json FROM handoff_records
        WHERE to_session_id = ? AND user_id = ?
          AND state IN ('running', 'claimed')
        ORDER BY updated_at DESC
        LIMIT 1`,
      [sessionId, userId],
    ) ?? null
  );
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> | null {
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

function readTaskIdFromPayload(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null;
  const markers = payload['taskMarkers'];
  if (typeof markers === 'object' && markers !== null && !Array.isArray(markers)) {
    const taskId = (markers as Record<string, unknown>)['taskId'];
    if (typeof taskId === 'string' && taskId.trim()) return taskId.trim();
  }
  if (typeof payload['taskId'] === 'string' && payload['taskId'].trim()) {
    return payload['taskId'].trim();
  }
  return null;
}

function readOwnedPathsFromPayload(payload: Record<string, unknown> | null): string[] {
  if (!payload) return [];
  const raw = payload['ownedPaths'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/** payload.goal 在错误消息里的展示上限：模型只需认出「不是这个任务」。 */
const TASK_GOAL_PREVIEW_CHARS = 80;

function readGoalFromPayload(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null;
  const goal = payload['goal'];
  if (typeof goal !== 'string') return null;
  const trimmed = goal.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > TASK_GOAL_PREVIEW_CHARS
    ? `${trimmed.slice(0, TASK_GOAL_PREVIEW_CHARS - 3)}...`
    : trimmed;
}

/**
 * `taskId 不匹配` 的统一消息。
 *
 * 只报「期望 X 实际 Y」时模型经常再猜一次；带上当前任务目标（payload.goal）能直接
 * 看出自己提交的是**另一个任务**，而不是 ID 写错了（2026-11-25 排障：模型把 T001 的
 * 完整结果提交到了期望 T005 的节点上）。
 */
function formatTaskIdMismatchMessage(input: {
  expectedTaskId: string;
  actualTaskId: string;
  goal: string | null;
}): string {
  const goalHint = input.goal ? `（当前任务：${input.goal}）` : '';
  return `taskId 不匹配：期望 ${input.expectedTaskId}${goalHint}，实际 ${input.actualTaskId}。请使用当前任务节点给出的 taskId，不要沿用历史任务的 ID。`;
}

/** 路径清单预览：最多 N 个，超出给总数。 */
function formatPathPreview(paths: readonly string[], limit: number): string {
  if (paths.length === 0) return '（未配置）';
  const head = paths.slice(0, limit).join(', ');
  return paths.length > limit ? `${head} 等 ${paths.length} 个` : head;
}

/**
 * `changedFiles 超出 ownedPaths` 的消息：同时给出越界清单与允许清单。
 * 只说「越界了哪几个」时模型往往再猜一次路径；把允许清单摆出来才能一次改对。
 */
function formatOwnedPathsViolationMessage(
  outOfScope: readonly string[],
  ownedPaths: readonly string[],
): string {
  return [
    `changedFiles 超出 ownedPaths：${formatPathPreview(outOfScope, 5)}。`,
    `允许的路径：${formatPathPreview(ownedPaths, 20)}。`,
    '若确需修改其它文件，请在 summary 里说明原因并请求 PM 扩大 ownedPaths。',
  ].join(' ');
}

// ─── 注册多层共享指令 ───────────────────────────────────────────────────────

makeReportProgress('executor');
makeReportProgress('reviewer');

makeMarkCompleted('pm1');
makeMarkCompleted('pm2');
makeMarkCompleted('executor');
makeMarkCompleted('reviewer');

makeMarkFailed('pm1');
makeMarkFailed('pm2');
makeMarkFailed('executor');
makeMarkFailed('reviewer');
