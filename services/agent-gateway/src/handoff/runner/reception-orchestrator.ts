/**
 * 260518-team-l1.3 · Reception → PM1 自动编排器（B1）
 *
 * 当 reception session 收到第一条 `user_input` 时，自动：
 *   1. 调 interaction-agent LLM 把自然语言意图改写为结构化指令
 *   2. 创建 handoff(reception → pm1)，把改写后的意图写入 payload
 *   3. 把 reception 的 substate 推到 'dispatching'，方便前端 UI 反馈
 *
 * 与 `POST /team/interaction-agent/rewrite` 路由的区别：
 *   - 路由是显式 HTTP 入口（前端可直接调）
 *   - 本模块是在 inbound submit 路径里调用的"隐式"编排
 *   - 二者共用 prompt + LLM 调用，避免分叉
 *
 * 关联文档：
 *   - docs/team-architecture-deferred-decisions.md D26（b 直答 vs 走 c 路由）
 *   - docs/team-architecture-l1-3-streaming-handoff-spec.md §1.1.3
 */

import {
  sqliteAll,
  sqliteGet,
  sqliteRun as dbSqliteRun,
  sqliteTransaction,
} from '../../infra/db.js';
import { recordInboundOutcome } from '../store/inbound-delivery.js';
import { isDepthUpgradeIntent, type OrchestrationDepth } from './orchestration-depth.js';
import { recordTeamRuntimeIncident } from '../../team/team-runtime-diagnostics-store.js';
import { createHash, randomUUID } from 'node:crypto';
import type { TeamReasoningEffort } from '@openAwork/shared';
import { resolveAuxiliaryLlmConfig } from '../../provider/auxiliary-llm-config.js';
import {
  describeUpstreamErrorForUser,
  type UpstreamErrorUserDescription,
} from '../../provider/retry-classify.js';
import { resolveMemberModelForSessionLayer } from '../bus/resolve-member-model.js';
import {
  cancelSupersededFailedHandoffs,
  createHandoff,
  getHandoff,
} from '../store/handoff-store.js';
import { publishHandoffEvent, publishTeamEvent } from '../bus/team-events-bus.js';
import { recordLatency } from '../bus/latency-monitor.js';
import { setSubstate, SUBSTATES_RECEPTION } from '../store/substate-store.js';
import {
  appendSessionMessageV2,
  getSessionMessageByRequestId,
} from '../../message/message-v2-adapter.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import type { InputImageContent } from '@openAwork/shared';
import { buildUserInputContent } from '../../message/input-image-content.js';
import {
  hasPlanChangeIntent,
  isDirectExecutionOperationIntent,
  isResumeCommandIntent,
  isTaskExecutionCommandIntent,
  routeByRules,
  routeByLlm,
  shouldAdoptWorkspaceArtifactsForIntent,
  type RouteResult,
  type RouteLlmContext,
} from './reception-router.js';
import { isBareConfirmationIntent } from '../capability/discussion-intent.js';
import { buildReceptionConversationHistory } from './reception-conversation-history.js';
import { resolveSessionWorkspacePath } from '../../session/session-workspace-resolution.js';
import {
  formatWorkspaceTaskSnapshotForPrompt,
  readWorkspaceTaskSnapshot,
  type WorkspaceTaskSnapshot,
} from '../../team/workspace-task-snapshot.js';
import {
  advanceReceptionGrill,
  clearReceptionGrill,
  formatFrontierPrompt,
  persistReceptionGrill,
  readReceptionGrill,
  startReceptionGrill,
} from './reception-grill-runner.js';
import {
  buildGrillConfirmation,
  type GrillConfirmationPayload,
} from '../capability/grill-confirmation.js';
import {
  buildTeamResumeContext,
  listTeamResumeIntakeHandoffs,
  resolveTeamRootSessionId,
  type TeamResumeContext,
  type TeamResumeHandoff,
} from '../../team/team-resume-context.js';
import {
  buildAuxiliaryTeamInstructionPrefix,
  prependAuxiliaryTeamInstructionPrefix,
} from '../../team/team-auxiliary-instruction-stack.js';

export const INTERACTION_AGENT_PROMPT_TEMPLATE = (
  intent: string,
  contextBlock: string,
) => `你是一个团队协作交互代理（interaction-agent）。你的任务是将用户的自然语言意图改写为结构化的团队任务指令。

改写要求：
1. 保留用户原始意图的核心语义
2. 将模糊需求拆解为可执行的子任务
3. 为每个子任务推荐合适的执行角色（planner/researcher/executor/reviewer）
4. 给出推荐的下一步动作
5. 用中文输出

【收敛而非回问】
- 默认替用户补全合理的默认假设，让团队能直接开工，不要把可自行判断的细节留成开放问题。
- 对能从常识 / 行业惯例 / 项目上下文推断的点（技术选型、命名、范围边界等），直接在改写结果里写明「假设：……」，不要作为待澄清项抛回。
- 只有当核心目标本身缺失或自相矛盾、无任何合理默认值时，才在改写结果里点出唯一一个真正需要用户确认的关键点。

【保持原始目标（强约束）】
- 保留用户原始需求中的动作词与最终目标（如部署 / 启动 / 构建 / 修复 / 删除等）；不得把「部署 / 运行」改写成补文档、补证据、写门禁脚本、做取证等旁支工作。
- 「改写结果」的 In scope 必须包含直接完成用户原始动作的执行步骤与可观察结果（例如容器/服务实际运行、端口可访问、构建产物存在）；文档、证据归档、评审、校验只能作为附属验收项，不能替代核心目标。
- 上下文中的工作区任务快照（.agentdocs/tasks.md）与对话历史只是背景材料：除非用户明确要求「继续 / 接着 / 恢复 / 执行现有任务」，或本次需求明确指向同一未完成事项，否则不得把历史任务清单写入 In scope，也不得写成「续接已有任务线」。
- 用户给出明确的新执行目标时，按新目标独立规划，不复用历史任务线的范围与验收标准。

用户意图：${intent}${contextBlock}

请按以下格式输出：
【改写结果】<改写后的结构化意图，含已采用的关键假设>
【推荐角色】<planner/researcher/executor/reviewer>
【下一步】<推荐的下一步动作>`;

function extractField(text: string, label: string): string | null {
  const pattern = new RegExp(`【${label}】(.+?)(?:【|$)`, 's');
  const match = pattern.exec(text);
  return match?.[1]?.trim() ?? null;
}

/**
 * 用户重新发消息开启新一轮规划时，自动作废旧链路遗留的 failed handoff：
 * 保留失败原因用于诊断，但状态收敛为 cancelled，避免长期计入 runtime health
 * 的 handoff_failure，或被「一键重试可恢复失败」按旧 payload 误重派。
 */
function supersedeFailedHandoffsForNewRound(input: {
  userId: string;
  receptionSessionId: string;
  clientRequestId: string;
}): void {
  try {
    const sessionRow = sqliteGet<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
      [input.receptionSessionId, input.userId],
    );
    const rootSessionId =
      resolveTeamRootSessionId({
        metadataJson: sessionRow?.metadata_json ?? null,
        sessionId: input.receptionSessionId,
        userId: input.userId,
      }) ?? input.receptionSessionId;
    const cancelledIds = cancelSupersededFailedHandoffs({
      userId: input.userId,
      rootSessionId,
      exceptClientRequestId: input.clientRequestId,
    });
    for (const handoffId of cancelledIds) {
      const record = getHandoff({ userId: input.userId, handoffId });
      if (!record) {
        continue;
      }
      publishHandoffEvent({
        type: 'handoff.cancelled',
        record,
        payload: { reason: 'superseded-by-new-round' },
      });
    }
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 清理上一轮 failed handoff 失败：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

function normalizeReceptionStreamClientRequestId(raw: string): string {
  if (raw.length <= 128) {
    return raw;
  }

  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 48);
  return `reception-client:${digest}`;
}

function createReceptionStreamClientRequestId(input: {
  clientIdempotencyKey?: string | null;
  streamClientRequestId?: string | null;
}): string {
  const explicitStreamId = input.streamClientRequestId?.trim();
  if (explicitStreamId && explicitStreamId.length > 0) {
    return normalizeReceptionStreamClientRequestId(explicitStreamId);
  }

  const legacyIdempotencyKey = input.clientIdempotencyKey?.trim();
  if (legacyIdempotencyKey && legacyIdempotencyKey.length > 0) {
    return normalizeReceptionStreamClientRequestId(legacyIdempotencyKey);
  }

  return `reception:${randomUUID()}`;
}

export interface OrchestrateReceptionInput {
  userId: string;
  /** reception session id（即 from_session_id） */
  receptionSessionId: string;
  /** 用户输入的原始 intent */
  userIntent: string;
  inputParts?: InputImageContent[];
  /** 可选上下文摘要 */
  context?: string | null;
  /**
   * 用户在方案审批中批准的方案正文。存在时强制走完整 PM1→PM2 编排（跳过 L1
   * 快车道与工作区旧产物接管），并随 handoff 传给 PM1 作为权威实施依据。
   */
  approvedPlan?: string | null;
  /** team workspace id（可选，会注入 handoff payload 让 c 拿到 constitution） */
  teamWorkspaceId?: string | null;
  /**
   * @deprecated 使用 persistUserMessage / persistAckMessage 替代
   *
   * 为兼容旧测试保留：true 时 user + ack 都写；false 时都不写。
   * 如果 persistUserMessage / persistAckMessage 显式给值，会以它们为准。
   */
  persistMessages?: boolean;
  /**
   * 是否在 LLM 之前同步写入用户消息。
   * 默认 true（让 reception session reload 能立刻看到用户输入）。
   * inbound HTTP 路径已在响应前同步写过，会传 false 避免重复。
   */
  persistUserMessage?: boolean;
  /**
   * 是否在 LLM 完成后写入 assistant ack 消息。
   * 默认 true（让用户看到团队的回应）。
   */
  persistAckMessage?: boolean;
  /**
   * 旧调用方传入的客户端幂等 key。这里仅作为 stream clientRequestId 的 fallback，
   * HTTP inbound 路径应优先传 streamClientRequestId。
   */
  clientIdempotencyKey?: string | null;
  /** stream/message 去重使用的 request id，必须满足 stream schema 的长度约束。 */
  streamClientRequestId?: string | null;
  requestedModelId?: string;
  requestedProviderId?: string;
  requestedThinkingEnabled?: boolean;
  requestedReasoningEffort?: TeamReasoningEffort;
  /**
   * 任务派发前是否自动跑完未完成的初始化步骤（了解项目 / 提取记忆 / 绑定工具）。
   * 默认 true（周全性：用户直接提任务时也先让团队了解项目）。仅在 orchestrate
   * 路径（真任务）生效；direct / clarify（闲聊问候）不触发，避免无谓等待。
   */
  autoRunInit?: boolean;
  /**
   * 内部使用：grill 确认后按已锁定意图重新进入编排时置 true，跳过 grill 预检与 grill 决策，
   * 避免对同一高影响意图再次进入拷问（否则会无限循环）。外部调用方不应设置。
   */
  __skipGrill?: boolean;
  /**
   * 内部使用：grill 确认后随 handoff payload 传给 pm1 的「共识已确认」数据，
   * 让 pm1 复用同一份已确认共识、不再二次拷问。外部调用方不应设置。
   */
  grillConfirmation?: GrillConfirmationPayload;
}

export interface OrchestrateReceptionResult {
  /** 是否真的触发了编排（feature flag 关、已存在活跃 handoff 等情况会跳过） */
  triggered: boolean;
  reason?: string;
  handoffId?: string;
  rewrittenIntent?: string;
  recommendedRole?: string;
  recommendedNextStep?: string;
}

/**
 * 检查 reception session 是否已有活跃的 handoff（pending/claimed/running）。
 * 有的话就跳过，避免一次输入触发多个并行 c 链路。
 */
function hasActiveHandoffFor(receptionSessionId: string): boolean {
  // 只看 reception 自己发出的 handoff：下游 PM1→PM2 / executor 活跃时，
  // 用户「继续」或升级流程仍可创建续接 handoff（既有续接语义，见
  // `仅 executor handoff 活跃时，续接回溯历史 intake` 与「升级时从当前进度续接」）。
  const rows = sqliteAll<{ id: string }>(
    `SELECT id FROM handoff_records
     WHERE from_session_id = ?
       AND state IN ('pending', 'claimed', 'running')
     LIMIT 1`,
    [receptionSessionId],
  );
  return rows.length > 0;
}

/**
 * 同步写一条 reception 用户消息（不触发任何 LLM 或 handoff）。
 * 用于 HTTP 路径在响应前同步保证用户能看到自己的输入，避免依赖异步编排完成时机。
 */
export function persistReceptionUserMessage(input: {
  userId: string;
  receptionSessionId: string;
  userIntent: string;
  inputParts?: InputImageContent[];
  streamClientRequestId?: string | null;
}): void {
  const content = buildUserInputContent(input.userIntent, input.inputParts);
  if (content.length === 0) return;
  try {
    appendSessionMessageV2({
      sessionId: input.receptionSessionId,
      userId: input.userId,
      role: 'user',
      content,
      clientRequestId: input.streamClientRequestId ?? null,
    });
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] persistReceptionUserMessage 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * In-process guard against concurrent reception→pm1 orchestration for the SAME
 * reception session. `hasActiveHandoffFor` (a DB read) and the eventual
 * `createHandoff` are separated by up to two LLM round-trips (the router, up to
 * 3s, plus the interaction-agent rewrite, up to 60s). Two `user_input` submits
 * that arrive without a shared `clientIdempotencyKey` (rapid double-send, two
 * tabs) both fire this fire-and-forget orchestrate, both pass the
 * active-handoff check (neither has created a handoff yet), and both
 * `createHandoff(reception→pm1)` — spawning two parallel pm1 chains, exactly
 * what the active-handoff guard is meant to prevent. A status read can't close
 * that window because the two reads interleave before either write. An
 * in-flight Set keyed by (userId, receptionSessionId) makes the second caller a
 * deterministic no-op (mirrors `inFlightPm2QualityReviews`). Cleared in
 * `finally`, so a crash releases the key instead of wedging the session.
 */
const inFlightReceptionOrchestrations = new Set<string>();

/**
 * 主入口：自动把 reception 的 user_input 转换为 handoff(reception → pm1)。
 *
 * 失败时不抛错（会通过 result.reason 返回），让调用方决定是否要把错误透给客户端。
 * 这里的设计原则是"orchestration 失败不阻塞 inbound 入库"——inbound 仍然落库了，
 * 用户可以通过 UI 重试 / 手动调 /team/interaction-agent/rewrite 兜底。
 */
export async function orchestrateReceptionInput(
  input: OrchestrateReceptionInput,
): Promise<OrchestrateReceptionResult> {
  // persistMessages（旧）作为默认值；若 persistUserMessage / persistAckMessage 显式给值则以它们为准
  const defaultPersist = input.persistMessages !== false;
  const persistUser = input.persistUserMessage ?? defaultPersist;
  const persistAck = input.persistAckMessage ?? defaultPersist;
  const streamClientRequestId = createReceptionStreamClientRequestId({
    clientIdempotencyKey: input.clientIdempotencyKey,
    streamClientRequestId: input.streamClientRequestId,
  });

  const delivery = sqliteGet<{ outcome_json: string | null; confirmed_input_json: string | null }>(
    `SELECT o.outcome_json, o.confirmed_input_json FROM team_inbound_outbox o JOIN session_inbound_messages i ON i.id = o.inbound_id
     WHERE i.user_id = ? AND i.to_session_id = ? AND o.request_id = ? LIMIT 1`,
    [input.userId, input.receptionSessionId, streamClientRequestId],
  );
  if (delivery?.outcome_json)
    return JSON.parse(delivery.outcome_json) as OrchestrateReceptionResult;
  if (delivery?.confirmed_input_json)
    input = { ...input, ...JSON.parse(delivery.confirmed_input_json) };
  const existing = sqliteGet<{ id: string }>(
    `SELECT id FROM handoff_records WHERE user_id = ? AND from_session_id = ? AND client_request_id = ? AND to_role_layer = 'pm1' LIMIT 1`,
    [input.userId, input.receptionSessionId, streamClientRequestId],
  );
  if (existing) return { triggered: true, handoffId: existing.id };

  // 1. 立刻把用户输入写入消息流（仅在 persistUser=true 时）
  if (persistUser) {
    persistReceptionUserMessage({
      userId: input.userId,
      receptionSessionId: input.receptionSessionId,
      userIntent: input.userIntent,
      inputParts: input.inputParts,
      streamClientRequestId,
    });
  }

  // §0.145 concurrent-orchestration guard: a second submit that lands while the
  // first is still inside its router / rewrite LLM calls must NOT create a
  // second reception→pm1 handoff. Treat it like an already-active handoff.
  const inFlightKey = `${input.userId}::${input.receptionSessionId}`;
  if (inFlightReceptionOrchestrations.has(inFlightKey)) {
    if (persistAck) {
      writeAckOnce(
        input.userId,
        input.receptionSessionId,
        FALLBACK_ACK_ORCHESTRATION_IN_FLIGHT,
        `${streamClientRequestId}:in-flight:ack`,
      );
    }
    return { triggered: false, reason: 'orchestration-in-flight' };
  }
  inFlightReceptionOrchestrations.add(inFlightKey);
  try {
    return await runReceptionOrchestrationBody(input, persistAck, streamClientRequestId);
  } finally {
    inFlightReceptionOrchestrations.delete(inFlightKey);
  }
}

async function runReceptionOrchestrationBody(
  input: OrchestrateReceptionInput,
  persistAck: boolean,
  streamClientRequestId: string,
): Promise<OrchestrateReceptionResult> {
  const activeHandoffExists = (): boolean => hasActiveHandoffFor(input.receptionSessionId);
  // 本轮主对话历史只读取一次：路由 / 改写共用同一份快照，避免路由期间
  // 并发到达的后续用户消息被改写模型误当成本轮历史。
  let turnConversationHistory: string | null | undefined;
  const getTurnConversationHistory = (): string | null => {
    if (turnConversationHistory === undefined) {
      turnConversationHistory = buildReceptionConversationHistory({
        sessionId: input.receptionSessionId,
        userId: input.userId,
        excludeClientRequestId: streamClientRequestId,
      });
    }
    return turnConversationHistory;
  };
  /**
   * 主对话是长驻前台，后台 handoff 是异步执行：已有后台任务时，只读提问 /
   * 澄清仍由快车道即时回答；会创建/推进后台工作的意图不能并行再起一条链，
   * 但也不能静默排队到整条链结束——先立即回执，再把入站项转为 deferred，
   * 由 dispatcher 在当前 handoff 终态后自动重新投递（无需用户重发）。
   */
  const respondWhileBackgroundRunning = (
    ackText: string,
    reason: 'already-running' | 'deferred-until-handoff-free',
  ): OrchestrateReceptionResult => {
    if (persistAck) {
      writeAckOnce(
        input.userId,
        input.receptionSessionId,
        ackText,
        `${streamClientRequestId}:${reason}:ack`,
      );
    }
    setSubstate({
      sessionId: input.receptionSessionId,
      substate: SUBSTATES_RECEPTION.AWAITING_DOWNSTREAM,
      userId: input.userId,
      roleLayer: 'reception',
    });
    return { triggered: false, reason };
  };
  const deferWorkForActiveHandoff = (): OrchestrateReceptionResult =>
    respondWhileBackgroundRunning(
      FALLBACK_ACK_DEFERRED_ACTIVE_HANDOFF,
      'deferred-until-handoff-free',
    );
  const acknowledgeAlreadyRunning = (): OrchestrateReceptionResult =>
    respondWhileBackgroundRunning(FALLBACK_ACK_ALREADY_RUNNING, 'already-running');

  const activeGrill =
    input.__skipGrill || input.approvedPlan ? null : readReceptionGrill(input.receptionSessionId);
  if (
    activeGrill &&
    activeGrill.intent.length > 0 &&
    activeGrill.state.confirmedAt === undefined &&
    (input.userIntent.trim().length > 0 || Boolean(input.inputParts?.length))
  ) {
    if (input.userIntent.trim().length === 0 && input.inputParts?.length) {
      const sources = [
        ...new Set([...(activeGrill.sourceRequestIds ?? []), streamClientRequestId]),
      ];
      if (sources.length > 20) {
        recordInboundOutcome(input.receptionSessionId, streamClientRequestId, {
          triggered: false,
          reason: 'too-many-image-sources',
        });
        if (persistAck)
          writeAck(
            input.userId,
            input.receptionSessionId,
            '图片补充轮次超过20次，请整合附件后重新提交。',
          );
        return { triggered: false, reason: 'too-many-image-sources' };
      }
      sqliteTransaction(() => {
        persistReceptionGrill(
          input.receptionSessionId,
          activeGrill.state,
          activeGrill.intent,
          sources,
        );
        recordInboundOutcome(input.receptionSessionId, streamClientRequestId, {
          triggered: false,
          reason: 'grill-images-added',
        });
      });
      if (persistAck)
        writeAck(
          input.userId,
          input.receptionSessionId,
          '已收到补充图片，请继续回答当前澄清问题。',
        );
      return { triggered: false, reason: 'grill-images-added' };
    }
    setSubstate({
      sessionId: input.receptionSessionId,
      substate: SUBSTATES_RECEPTION.GRILLING,
      userId: input.userId,
      roleLayer: 'reception',
    });
    const advanced = advanceReceptionGrill({ state: activeGrill.state, reply: input.userIntent });

    if (advanced.kind === 'confirmed') {
      const confirmedIntent = activeGrill.intent || input.userIntent;
      const confirmation = buildGrillConfirmation(advanced.state, confirmedIntent);
      const originals = (activeGrill.sourceRequestIds ?? []).map((clientRequestId) =>
        getSessionMessageByRequestId({
          clientRequestId,
          role: 'user',
          sessionId: input.receptionSessionId,
          userId: input.userId,
        }),
      );
      if (originals.some((message) => !message)) {
        recordInboundOutcome(input.receptionSessionId, streamClientRequestId, {
          triggered: false,
          reason: 'image-source-unavailable',
        });
        if (persistAck)
          writeAck(
            input.userId,
            input.receptionSessionId,
            '原始图片消息已不可用，请重新上传后再确认。',
          );
        return { triggered: false, reason: 'image-source-unavailable' };
      }
      const images = [
        ...originals.flatMap((message) =>
          message!.message.content.filter(
            (part): part is InputImageContent => part.type === 'input_image',
          ),
        ),
        ...(input.inputParts ?? []),
      ];
      const inputParts = [
        ...new Map(
          images.map((image) => [image.imageUrl ?? image.artifactId ?? image.fileId, image]),
        ).values(),
      ];
      if (inputParts.length > 20) {
        recordInboundOutcome(input.receptionSessionId, streamClientRequestId, {
          triggered: false,
          reason: 'too-many-images',
        });
        if (persistAck)
          writeAck(
            input.userId,
            input.receptionSessionId,
            '本次需求图片超过20张，请减少附件后重新提交。',
          );
        return { triggered: false, reason: 'too-many-images' };
      }
      sqliteTransaction(() => {
        clearReceptionGrill(input.receptionSessionId);
        dbSqliteRun(
          `UPDATE team_inbound_outbox SET confirmed_input_json = ? WHERE request_id = ? AND inbound_id IN (SELECT id FROM session_inbound_messages WHERE user_id = ? AND to_session_id = ?)`,
          [
            JSON.stringify({
              userIntent: confirmedIntent,
              inputParts,
              __skipGrill: true,
              ...(confirmation ? { grillConfirmation: confirmation } : {}),
            }),
            streamClientRequestId,
            input.userId,
            input.receptionSessionId,
          ],
        );
      });
      if (persistAck) {
        writeAck(input.userId, input.receptionSessionId, '共识已确认，开始按此派发任务。');
      }
      return await runReceptionOrchestrationBody(
        {
          ...input,
          userIntent: confirmedIntent,
          ...(inputParts.length ? { inputParts } : {}),
          __skipGrill: true,
          ...(confirmation ? { grillConfirmation: confirmation } : {}),
        },
        persistAck,
        streamClientRequestId,
      );
    }

    if (advanced.kind === 'cancelled') {
      sqliteTransaction(() => {
        clearReceptionGrill(input.receptionSessionId);
        recordInboundOutcome(input.receptionSessionId, streamClientRequestId, {
          triggered: false,
          reason: 'grill-cancelled',
        });
      });
      setSubstate({
        sessionId: input.receptionSessionId,
        substate: SUBSTATES_RECEPTION.IDLE,
        userId: input.userId,
        roleLayer: 'reception',
      });
      if (persistAck) {
        writeAck(input.userId, input.receptionSessionId, '已取消本次任务，未创建任何派发。');
      }
      return { triggered: false, reason: 'grill-cancelled' };
    }

    if (advanced.kind === 'exhausted') {
      // 复用现有「等待用户」子状态，不新增 substate 值。
      setSubstate({
        sessionId: input.receptionSessionId,
        substate: SUBSTATES_RECEPTION.AWAITING_CONFIRMATION,
        userId: input.userId,
        roleLayer: 'reception',
      });
    }

    const sourceRequestIds = [
      ...new Set([
        ...(activeGrill.sourceRequestIds ?? []),
        ...(input.inputParts?.length ? [streamClientRequestId] : []),
      ]),
    ];
    if (sourceRequestIds.length > 20) {
      recordInboundOutcome(input.receptionSessionId, streamClientRequestId, {
        triggered: false,
        reason: 'too-many-image-sources',
      });
      if (persistAck)
        writeAck(
          input.userId,
          input.receptionSessionId,
          '图片补充轮次超过20次，请整合附件后重新提交。',
        );
      return { triggered: false, reason: 'too-many-image-sources' };
    }
    sqliteTransaction(() => {
      persistReceptionGrill(
        input.receptionSessionId,
        advanced.state,
        activeGrill.intent,
        sourceRequestIds,
      );
      recordInboundOutcome(input.receptionSessionId, streamClientRequestId, {
        triggered: false,
        reason: `grill-${advanced.kind}`,
      });
    });
    if (persistAck && advanced.text) {
      writeAck(input.userId, input.receptionSessionId, advanced.text);
    }
    return { triggered: false, reason: `grill-${advanced.kind}` };
  }

  const receptionMemberModel = resolveMemberModelForSessionLayer({
    sessionId: input.receptionSessionId,
    layer: 'reception',
  });
  let auxiliaryContext:
    | {
        llmConfig: NonNullable<Awaited<ReturnType<typeof resolveAuxiliaryLlmConfig>>>;
        instructionPrefix: string | null;
      }
    | null
    | undefined;
  const ensureAuxiliaryContext = async () => {
    if (auxiliaryContext !== undefined) {
      return auxiliaryContext;
    }
    const llmConfig = await resolveAuxiliaryLlmConfig(input.userId, receptionMemberModel);
    if (!llmConfig) {
      auxiliaryContext = null;
      return auxiliaryContext;
    }
    auxiliaryContext = {
      llmConfig,
      instructionPrefix: await buildAuxiliaryTeamInstructionPrefix({
        userId: input.userId,
        sessionId: input.receptionSessionId,
        teamWorkspaceId: input.teamWorkspaceId ?? null,
        roleLayer: 'reception',
      }),
    };
    return auxiliaryContext;
  };

  // ─── L1.2 b.router：意图路由判断 ─────────────────────────────────────────
  // 规则做确定性预筛（问候/致谢→direct，空/极短→clarify），其余交给 LLM。
  // LLM 同时看到用户输入和历史任务上下文，判断是 resume / orchestrate / direct / clarify。
  // grill 确认后跳过重复路由：确认后的 intent 仍可能命中 grill/clarify 等分支，导致
  // 反复回问或误判，故直接进入 orchestrate。
  const approvedPlan =
    typeof input.approvedPlan === 'string' && input.approvedPlan.trim().length > 0
      ? input.approvedPlan.trim()
      : null;
  let routeResult: RouteResult;
  // 用户已在方案审批（ExitPlanMode）中批准方案：确定性进入完整编排（≥L2），
  // 不走 L1 快车道、不依赖路由模型重新猜测意图，也不重新 grill。
  if (approvedPlan) {
    routeResult = {
      decision: 'orchestrate',
      decisionSource: 'rule',
      reason: '团队方案审批已通过，进入实施编排',
      orchestrationDepth: 'L2',
    };
  } else if (!input.__skipGrill && isResumeCommandIntent(input.userIntent)) {
    if (activeHandoffExists()) {
      return acknowledgeAlreadyRunning();
    }
    const resumeResult = await tryResumePreviousWork({
      userId: input.userId,
      receptionSessionId: input.receptionSessionId,
      userIntent: input.userIntent,
      teamWorkspaceId: input.teamWorkspaceId ?? null,
      persistAck,
      streamClientRequestId,
    });
    if (resumeResult.handled && resumeResult.result) {
      return resumeResult.result;
    }
  }
  // ─── T-17 显式升级：用户要求「升级为完整流程」→ 强制完整链路（L3）───────
  // 优先尝试续接既有产物（PM1 读已有 spec/plan/tasks，不重复生成）；没有可复用
  // 产物时仍按完整流程执行。升级请求不参与路由，避免被当成「太短」而回问。
  if (!input.__skipGrill && isDepthUpgradeIntent(input.userIntent)) {
    if (activeHandoffExists()) {
      // 升级请求会创建/推进完整流程，与其它工作意图同口径：立即回执并转 deferred，
      // 等当前 reception 的活跃 handoff 收尾后自动处理。
      return deferWorkForActiveHandoff();
    }
    const upgradeResume = await tryResumePreviousWork({
      userId: input.userId,
      receptionSessionId: input.receptionSessionId,
      userIntent: input.userIntent,
      teamWorkspaceId: input.teamWorkspaceId ?? null,
      persistAck,
      streamClientRequestId,
    });
    if (upgradeResume.handled && upgradeResume.result) {
      return upgradeResume.result;
    }
    routeResult = {
      decision: 'orchestrate',
      decisionSource: 'rule',
      reason: '用户要求升级为完整流程',
      orchestrationDepth: 'L3',
    };
  } else if (input.__skipGrill) {
    routeResult = {
      decision: 'orchestrate',
      decisionSource: 'rule',
      reason: 'grill 已确认，跳过重复路由',
    };
  } else if (isBareConfirmationIntent(input.userIntent)) {
    // 方案讨论中的裸确认（「对」「可以」）不再直接创建实施 handoff：
    // 真正的实施入口是 ExitPlanMode 方案审批；这里继续以 clarify 只读对话
    // 承接，由模型结合上下文决定是继续讨论还是发起方案审批。
    routeResult = {
      decision: 'discuss',
      decisionSource: 'rule',
      reason: '讨论阶段短确认不直接进入实施，继续 clarify 对话',
    };
  } else if (input.userIntent.trim().length === 0 && input.inputParts?.length) {
    routeResult = {
      decision: 'light',
      decisionSource: 'rule',
      reason: '纯图片输入交给接待模型理解',
    };
  } else {
    const ruled = routeByRules(input.userIntent);
    if (ruled) {
      routeResult = ruled;
    } else {
      const resolvedAuxiliaryContext = await ensureAuxiliaryContext();
      if (!resolvedAuxiliaryContext) {
        if (persistAck) {
          writeAck(input.userId, input.receptionSessionId, FALLBACK_ACK_NO_LLM);
        }
        return { triggered: false, reason: 'no-llm-config' };
      }
      const { llmConfig, instructionPrefix } = resolvedAuxiliaryContext;
      // 构建 LLM 路由上下文：让 LLM 看到上次任务的状态，从而判断是否需要续接
      const routeLlmContext = await buildRouteLlmContext({
        userId: input.userId,
        receptionSessionId: input.receptionSessionId,
        streamClientRequestId,
        conversationHistory: getTurnConversationHistory(),
      });

      const { requestWorkflowLlmCompletion } = await import('../../routes/workflow-llm.js');
      routeResult = await routeByLlm(
        input.userIntent,
        async (prompt, signal) => {
          return requestWorkflowLlmCompletion({
            apiBaseUrl: llmConfig.apiBaseUrl,
            apiKey: llmConfig.apiKey,
            model: llmConfig.model,
            ...(llmConfig.providerType ? { providerType: llmConfig.providerType } : {}),
            ...(llmConfig.upstreamProtocol ? { upstreamProtocol: llmConfig.upstreamProtocol } : {}),
            ...(llmConfig.openaiFastMode === true ? { openaiFastMode: true } : {}),
            signal,
            ...(input.inputParts?.length ? { inputParts: input.inputParts } : {}),
            prompt: prependAuxiliaryTeamInstructionPrefix({
              instructionPrefix,
              prompt,
            }),
            temperature: 0.1,
            usageContext: {
              userId: input.userId,
              sessionId: input.receptionSessionId,
              layer: 'reception',
              clientRequestId: streamClientRequestId,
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
        },
        routeLlmContext,
      );
    }
  }

  // 规则直接判定为 orchestrate / resume 时也要在进入任何 await（深度判定、自动初始化）
  // 之前固定本轮历史快照，保证改写阶段拿到的是「本轮开始时」的活跃历史。
  if (routeResult.decision === 'orchestrate' || routeResult.decision === 'resume') {
    getTurnConversationHistory();
  }

  // 写 audit log（L1.4 要求）——路由决策只记录到审计日志，不展示给用户
  logRouteDecision(input.userId, input.receptionSessionId, routeResult);

  // 路由决策过程消息不写入 message_v2——用户不需要看到"路由判断：orchestrate"
  // 这样的内部过程信息。路由失败时静默降级继续，由后续路径（direct/light/orchestrate/
  // clarify/resume）的处理逻辑决定给用户展示什么。

  // ─── 路径 A：direct/light/discuss → b.companion 直接回答（走 stream） ──────
  // light 只读任务和 direct 前台消息都留在 reception：不自动初始化、不做意图改写、
  // 不创建 reception→pm1 handoff，避免简单了解任务展开成完整团队层级。
  // discuss 是「方案讨论」：同样不创建 handoff，但本轮用 clarify 模式（只读工具白名单 +
  // 澄清/方案提示词），确保讨论阶段不会直接改代码或派发实施。
  // T-16 的 L1 快车道复用同一承载方式（见下方 fastLane），因此这里抽成局部函数，
  // 避免两条浅编排路径各写一份 stream 调用与失败反馈。
  const runReceptionFastLane = async (
    reason: string,
    dialogueMode: 'clarify' | 'coding' = 'coding',
  ): Promise<OrchestrateReceptionResult> => {
    setSubstate({
      sessionId: input.receptionSessionId,
      substate: SUBSTATES_RECEPTION.CHATTING,
      userId: input.userId,
      roleLayer: 'reception',
    });
    const directStartedAt = Date.now();
    let directFailed = false;
    try {
      const { runSessionInBackground } = await import('../../routes/stream-runtime.js');
      // 使用与 inbound 端点相同的 clientRequestId，这样 stream 管线的
      // persistStreamUserMessage 会检测到已有该 requestId 的消息并跳过，
      // 避免用户消息重复写入（Fix #1/#2）。
      const directResult = await runSessionInBackground({
        sessionId: input.receptionSessionId,
        userId: input.userId,
        requestData: {
          // direct/light 是 router 判定的「前台轻量承接」，本轮不该再套 reception 的默认
          // clarify 人设（否则简单问题被做多轮提问 + 强制 __grill_confirm__ 确认）。走 stream
          // 的请求级 dialogueMode 覆盖（stream.ts 中请求优先于会话 metadata），只影响本轮、
          // 不改持久态；grill/clarify 分支不经模型轮次，仍走确定性澄清链条。
          // discuss 轮则显式用 clarify（只读工具 + 方案讨论提示词），避免讨论阶段直接实施。
          dialogueMode,
          message: input.userIntent,
          ...(input.inputParts?.length ? { inputParts: input.inputParts } : {}),
          model: input.requestedModelId ?? 'default',
          ...(input.requestedProviderId ? { providerId: input.requestedProviderId } : {}),
          ...(input.requestedThinkingEnabled !== undefined
            ? { thinkingEnabled: input.requestedThinkingEnabled }
            : {}),
          ...(input.requestedReasoningEffort
            ? { reasoningEffort: input.requestedReasoningEffort }
            : {}),
          clientRequestId: streamClientRequestId,
        },
      });
      if (directResult && (directResult.statusCode >= 400 || directResult.stopReason === 'error'))
        throw new Error('direct-stream-failed');
    } catch (err) {
      directFailed = true;
      logGatewayWarn(
        `[reception-orchestrator] reception direct/light stream 失败：${err instanceof Error ? err.message : String(err)}`,
      );
      if (persistAck) {
        writeAck(input.userId, input.receptionSessionId, '直接回答时出错，请重试。');
      }
    } finally {
      recordLatency('a_to_b_direct', Date.now() - directStartedAt, input.userId);
    }
    setSubstate({
      sessionId: input.receptionSessionId,
      // 快车道回答期间后台 handoff 可能仍在运行：回复结束后恢复“等待下游”状态；
      // 没有活跃 handoff 才回 idle。否则顶部进度条会把进行中的团队任务误报为空闲。
      substate: hasActiveHandoffFor(input.receptionSessionId)
        ? SUBSTATES_RECEPTION.AWAITING_DOWNSTREAM
        : SUBSTATES_RECEPTION.IDLE,
      userId: input.userId,
      roleLayer: 'reception',
    });
    return {
      triggered: false,
      reason: directFailed ? 'direct-failed' : reason,
    };
  };

  if (
    routeResult.decision === 'direct' ||
    routeResult.decision === 'light' ||
    routeResult.decision === 'discuss'
  ) {
    return await runReceptionFastLane(
      routeResult.decision === 'light'
        ? 'light-answer'
        : routeResult.decision === 'discuss'
          ? 'discuss-answer'
          : 'direct-answer',
      routeResult.decision === 'discuss' ? 'clarify' : 'coding',
    );
  }

  // 非直答分支（clarify 除外）会创建/推进后台工作。后台任务进行中时不能并行
  // 再起第二条 PM1/PM2 链，但主对话仍应即时响应：工作意图回执后转 deferred，
  // 续接/升级指令直接确认当前任务正在运行。
  if (activeHandoffExists() && routeResult.decision !== 'clarify') {
    if (routeResult.decision === 'resume') {
      return acknowledgeAlreadyRunning();
    }
    return deferWorkForActiveHandoff();
  }

  /**
   * T-16：路由未给出深度时的兜底判据。模型不可用 / 超时 / 输出非法时
   * `resolveOrchestrationDepth` 会保守返回 L2（因此不进入快车道），这里额外记录降级原因，
   * 让「深度没定下来」成为可观测事件而不是静默行为。
   */
  const resolveFastLaneDepth = async (): Promise<OrchestrationDepth | undefined> => {
    const { resolveOrchestrationDepth } = await import('./orchestration-depth.js');
    let callLlm: ((prompt: string, signal: AbortSignal) => Promise<string>) | undefined;
    try {
      const auxiliary = await ensureAuxiliaryContext();
      if (auxiliary) {
        const { requestWorkflowLlmCompletion } = await import('../../routes/workflow-llm.js');
        const { llmConfig, instructionPrefix } = auxiliary;
        callLlm = (prompt, signal) =>
          requestWorkflowLlmCompletion({
            apiBaseUrl: llmConfig.apiBaseUrl,
            apiKey: llmConfig.apiKey,
            model: llmConfig.model,
            ...(llmConfig.providerType ? { providerType: llmConfig.providerType } : {}),
            ...(llmConfig.upstreamProtocol ? { upstreamProtocol: llmConfig.upstreamProtocol } : {}),
            ...(llmConfig.openaiFastMode === true ? { openaiFastMode: true } : {}),
            signal,
            prompt: prependAuxiliaryTeamInstructionPrefix({ instructionPrefix, prompt }),
            temperature: 0.1,
            usageContext: {
              userId: input.userId,
              sessionId: input.receptionSessionId,
              layer: 'reception',
              clientRequestId: streamClientRequestId,
            },
          });
      }
    } catch (err) {
      logGatewayWarn(
        `[reception-orchestrator] 深度兜底判据不可用：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const resolved = await resolveOrchestrationDepth({
      intent: input.userIntent,
      ...(callLlm ? { callLlm } : {}),
    });
    if (resolved.source === 'degraded') {
      logGatewayWarn(
        `[reception-orchestrator] 编排深度降级为 ${resolved.depth}：${resolved.reason}`,
      );
      // T-18：深度降级是可观测事件，不能只留在日志里——否则无法解释
      // 「这次为什么走了完整流程」，也无法统计判据命中率。
      recordTeamRuntimeIncident({
        category: 'depth_degraded',
        code: 'depth-rule-uncertain',
        context: {
          depth: resolved.depth,
          reason: resolved.reason,
          receptionSessionId: input.receptionSessionId,
        },
        message: `编排深度判据不确定，保守按 ${resolved.depth} 执行：${resolved.reason}`,
        severity: 'warning',
        timestamp: Date.now(),
        userId: input.userId,
      });
    }
    return resolved.depth;
  };

  // ─── 路径 B：clarify → b.companion 追问 ────────────────────────────────
  if (routeResult.decision === 'clarify') {
    if (persistAck) {
      const clarifyText = routeResult.llmError
        ? buildRouterFailureAck(routeResult.llmError)
        : routeResult.clarifyKind === 'too_short'
          ? '你这次输入的内容太少了，我还没法准确判断你是想提问、查资料，还是要我直接开始做事。请再补一句更具体的目标，例如“帮我解释 XX”“帮我修复 XX”“帮我实现 XX”。'
          : '我需要更多信息才能帮你。能否详细描述一下你想做什么？';
      writeAck(input.userId, input.receptionSessionId, clarifyText);
    }
    return { triggered: false, reason: 'clarify-needed' };
  }

  // ─── 路径 B2：grill → 高影响意图先做多轮澄清拷问（frontier）─────────────
  if (routeResult.decision === 'grill' && !input.__skipGrill) {
    setSubstate({
      sessionId: input.receptionSessionId,
      substate: SUBSTATES_RECEPTION.GRILLING,
      userId: input.userId,
      roleLayer: 'reception',
    });
    const state = startReceptionGrill(input.userIntent);
    sqliteTransaction(() => {
      persistReceptionGrill(
        input.receptionSessionId,
        state,
        input.userIntent,
        input.inputParts?.length ? [streamClientRequestId] : undefined,
      );
      recordInboundOutcome(input.receptionSessionId, streamClientRequestId, {
        triggered: false,
        reason: 'grill-started',
      });
    });
    if (persistAck) {
      writeAck(input.userId, input.receptionSessionId, formatFrontierPrompt(state));
    }
    return { triggered: false, reason: 'grill-started' };
  }

  // ─── 路径 D：resume → 续接上次未完成任务，跳过 LLM 意图改写 ─────────────
  //
  // 用户表达"继续/接着/往下"等延续意图时，先检查是否存在未完成任务。
  // 如果有 → 直接创建 handoff(reception→pm1)，在 payload 中标记 isResume=true，
  //           PM1 收到后会优先读取已有 spec/plan/tasks 产物并续接，而非重新规划。
  // 如果没有 → 降级为路径 C（orchestrate），让 PM1 正常规划新任务。
  if (routeResult.decision === 'resume') {
    const resumeResult = await tryResumePreviousWork({
      userId: input.userId,
      receptionSessionId: input.receptionSessionId,
      userIntent: input.userIntent,
      teamWorkspaceId: input.teamWorkspaceId ?? null,
      persistAck,
      streamClientRequestId,
    });

    if (resumeResult.handled && resumeResult.result) {
      return resumeResult.result;
    }
    // 没有可恢复的工作 → 降级走路径 C
    if (persistAck && resumeResult.fallbackMessage) {
      writeAck(input.userId, input.receptionSessionId, resumeResult.fallbackMessage);
    }
  }

  // ─── 路径 C：orchestrate → 走 c→d→e/f/g 链路 ──────────────────────────

  // T-16 L1 快车道：改动面只有单文件/单函数且不碰 schema·迁移·权限·构建配置时，
  // 不建 PM1/PM2、不做意图改写、也不跑自动初始化，直接复用接待层的后台执行。
  // 深度由路由给出（规则），路由不确定时用模型兜底；兜底失败按 L2 保守处理，
  // 不会把小改动误升级，也不会把大改动误降级。
  const resolvedDepth =
    routeResult.orchestrationDepth ??
    (routeResult.decision === 'orchestrate' ? await resolveFastLaneDepth() : undefined);
  if (resolvedDepth === 'L1') {
    // T-17 深度可见：快车道也要让用户看到本次没有创建规划与派发，并给出升级入口。
    if (persistAck) {
      writeAck(input.userId, input.receptionSessionId, buildFastLaneAck());
    }
    return await runReceptionFastLane('l1-fast-lane');
  }

  // 自动初始化前置（周全性补强）：用户直接提了真任务但初始化还没做完时，
  // 先把未完成的初始化步骤自动跑完（了解项目 / 提取记忆 / 绑定工具），再派发任务。
  // best-effort：失败不阻塞任务。完成后用最新产物覆盖 context，让 pm1 拿到项目理解。
  let effectiveContext = input.context ?? null;
  if (input.autoRunInit !== false) {
    try {
      const {
        ensureTeamInitBeforeTask,
        buildInitContextFromState,
        selectAutoRunnableInitStepKeys,
      } = await import('../../team/init/team-init-autorun.js');
      const { loadTeamInitSessionContext } = await import('../../team/init/team-init-store.js');

      // 预检：若有未完成、且存在待执行（proposed）步骤，先回一句「正在了解项目」让
      // 用户安心（自动初始化含 LLM 架构理解，可能耗时）。仅在确实要跑时写，避免噪音。
      const preCtx = loadTeamInitSessionContext(input.receptionSessionId, input.userId);
      const deferredEmptyProjectInit =
        preCtx?.teamInit?.projectKind === 'empty' &&
        preCtx.teamInit.phase !== 'skipped' &&
        input.userIntent.trim().length > 0 &&
        preCtx.teamInit.steps.some(
          (s) =>
            (s.key === 'bind-tools-per-layer' || s.key === 'scaffold-memory') &&
            s.status === 'not_applicable',
        );
      const autoRunnableInitKeys = preCtx?.teamInit
        ? selectAutoRunnableInitStepKeys(preCtx.teamInit)
        : [];
      const willRunInit =
        preCtx?.teamInit != null &&
        preCtx.teamInit.phase !== 'skipped' &&
        (autoRunnableInitKeys.length > 0 || deferredEmptyProjectInit);
      if (willRunInit && persistAck) {
        writeAck(
          input.userId,
          input.receptionSessionId,
          deferredEmptyProjectInit
            ? '收到。这个工作区目前是空项目，我会先根据你的目标准备项目记忆并绑定合适工具，然后开始处理需求…'
            : '收到，我先快速了解一下你的项目（读取结构 / 记忆、按需绑定工具），随后立刻开始处理你的需求…',
        );
      }

      const initResult = await ensureTeamInitBeforeTask({
        sessionId: input.receptionSessionId,
        userId: input.userId,
        taskGoal: input.userIntent,
      });
      if (initResult.ran) {
        const freshContext = buildInitContextFromState(initResult.state);
        if (freshContext) {
          effectiveContext =
            approvedPlan && input.context ? `${input.context}\n\n${freshContext}` : freshContext;
        }
        if (initResult.failedSteps.length > 0) {
          console.warn(
            `[reception-orchestrator] auto-init 部分步骤失败（${initResult.failedSteps.join(', ')}），继续派发任务`,
          );
        }
      }
    } catch (err) {
      logGatewayWarn(
        `[reception-orchestrator] auto-init 失败，跳过初始化继续派发：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  setSubstate({
    sessionId: input.receptionSessionId,
    substate: SUBSTATES_RECEPTION.ROUTING,
    userId: input.userId,
    roleLayer: 'reception',
  });

  const resolvedAuxiliaryContext = await ensureAuxiliaryContext();
  if (!resolvedAuxiliaryContext) {
    setSubstate({
      sessionId: input.receptionSessionId,
      substate: SUBSTATES_RECEPTION.IDLE,
      userId: input.userId,
      roleLayer: 'reception',
    });
    if (persistAck) {
      writeAck(input.userId, input.receptionSessionId, FALLBACK_ACK_NO_LLM);
    }
    return { triggered: false, reason: 'no-llm-config' };
  }
  const { llmConfig, instructionPrefix } = resolvedAuxiliaryContext;

  let rewritten = '';
  let reuseWorkspaceArtifacts = false;
  try {
    const { requestWorkflowLlmCompletion } = await import('../../routes/workflow-llm.js');
    const workspaceSnapshot = await loadWorkspaceSnapshotForReception({
      userId: input.userId,
      receptionSessionId: input.receptionSessionId,
    });
    reuseWorkspaceArtifacts =
      !approvedPlan &&
      shouldAdoptWorkspaceArtifactsForIntent(input.userIntent) &&
      workspacePlanningArtifactsReady(workspaceSnapshot);
    // 只有明确要续接/执行现有任务时才把旧任务清单注入改写 prompt；
    // 新执行目标（如「部署到本地 Docker」）不能被工作区历史任务线劫持。
    const isContinuationIntent =
      isTaskExecutionCommandIntent(input.userIntent) || isResumeCommandIntent(input.userIntent);
    const workspaceTaskContext =
      workspaceSnapshot && !hasPlanChangeIntent(input.userIntent) && isContinuationIntent
        ? formatWorkspaceTaskSnapshotForPrompt(workspaceSnapshot)
        : null;
    const contextParts = [
      effectiveContext ? `当前工作区上下文摘要：\n${effectiveContext}` : '',
      workspaceTaskContext ? `工作区任务自动识别结果：\n${workspaceTaskContext}` : '',
      getTurnConversationHistory() ?? '',
    ].filter((part) => part.length > 0);
    const contextBlock = contextParts.length > 0 ? `\n\n${contextParts.join('\n\n')}` : '';
    rewritten = await requestWorkflowLlmCompletion({
      apiBaseUrl: llmConfig.apiBaseUrl,
      apiKey: llmConfig.apiKey,
      model: llmConfig.model,
      ...(llmConfig.providerType ? { providerType: llmConfig.providerType } : {}),
      ...(llmConfig.upstreamProtocol ? { upstreamProtocol: llmConfig.upstreamProtocol } : {}),
      ...(llmConfig.openaiFastMode === true ? { openaiFastMode: true } : {}),
      prompt: prependAuxiliaryTeamInstructionPrefix({
        instructionPrefix,
        prompt: INTERACTION_AGENT_PROMPT_TEMPLATE(input.userIntent, contextBlock),
      }),
      ...(input.inputParts?.length ? { inputParts: input.inputParts } : {}),
      temperature: 0.3,
      usageContext: {
        userId: input.userId,
        sessionId: input.receptionSessionId,
        layer: 'reception',
        clientRequestId: streamClientRequestId,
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
    logGatewayWarn(
      `[reception-orchestrator] LLM 调用失败：${err instanceof Error ? err.message : String(err)}`,
    );
    setSubstate({
      sessionId: input.receptionSessionId,
      substate: SUBSTATES_RECEPTION.IDLE,
      userId: input.userId,
      roleLayer: 'reception',
    });
    if (persistAck) {
      writeAck(
        input.userId,
        input.receptionSessionId,
        buildLlmFailureAck({
          description: describeUpstreamErrorForUser(err),
          model: llmConfig.model,
          ...(llmConfig.providerType ? { providerType: llmConfig.providerType } : {}),
          apiBaseUrl: llmConfig.apiBaseUrl,
        }),
      );
    }
    return { triggered: false, reason: 'llm-failed' };
  }

  const rewrittenIntent = extractField(rewritten, '改写结果') || rewritten;
  const recommendedRole = extractField(rewritten, '推荐角色') || 'planner';
  const recommendedNextStep =
    extractField(rewritten, '下一步') ||
    '可将这条改写结果继续落到 Team 任务、共享运行跟进项或执行角色分工。';

  // 创建 handoff(reception → pm1)，把意图 + workspace id 都塞进 payload，
  // pm1-runner 会从 payload 里读 teamWorkspaceId 来注入 constitution
  if (activeHandoffExists()) {
    return deferWorkForActiveHandoff();
  }
  supersedeFailedHandoffsForNewRound({
    userId: input.userId,
    receptionSessionId: input.receptionSessionId,
    clientRequestId: streamClientRequestId,
  });
  // 执行型操作（本地 docker 部署 / 启动 / 重启等）走轻量直达路径：
  // PM1 用确定性模板生成最小合规产物并交给 PM2 派发，不再让需求卡在三段
  // LLM 规划与格式校验上。方案审批后的落地仍走完整规划路径。
  const executionFastPath = !approvedPlan && isDirectExecutionOperationIntent(input.userIntent);
  const handoff = createHandoff({
    userId: input.userId,
    fromSessionId: input.receptionSessionId,
    fromRoleLayer: 'reception',
    toRoleLayer: 'pm1',
    clientRequestId: streamClientRequestId,
    idempotencyKey: `inbound:${input.userId}:${input.receptionSessionId}:${streamClientRequestId}`,
    payload: {
      sourceIntent: input.userIntent,
      rewrittenIntent,
      ...(input.inputParts?.length ? { inputParts: input.inputParts } : {}),
      recommendedRole,
      recommendedNextStep,
      teamWorkspaceId: input.teamWorkspaceId ?? null,
      // 方案审批通过后，把用户批准的方案原文一并交给 PM1，作为生成
      // spec / plan / tasks 的权威依据（避免改写摘要丢失方案细节）。
      ...(approvedPlan ? { approvedPlan } : {}),
      ...(executionFastPath ? { executionFastPath: true } : {}),
      // T-18：本次编排深度随任务落库，任务面板与事后复盘都能看到「为什么走了完整流程」。
      ...(resolvedDepth ? { orchestrationDepth: resolvedDepth } : {}),
      ...(input.grillConfirmation ? { grillConfirmation: input.grillConfirmation } : {}),
      ...(reuseWorkspaceArtifacts ? { reuseWorkspaceArtifacts: true } : {}),
    },
  });

  publishHandoffEvent({
    type: 'handoff.created',
    record: handoff,
    payload: {
      orchestrator: 'reception-auto',
      sourceIntent: input.userIntent,
      rewrittenIntent,
    },
  });

  // 推到 dispatching → awaiting_downstream：前端 UI 能反馈"团队正在接管"
  setSubstate({
    sessionId: input.receptionSessionId,
    substate: SUBSTATES_RECEPTION.AWAITING_DOWNSTREAM,
    userId: input.userId,
    roleLayer: 'reception',
  });

  // 让前端订阅者能立刻看到事件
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
      rewrittenIntent,
      recommendedRole,
      recommendedNextStep,
    },
  });

  // 把"已派发给 c 层"的 ack 写入 reception 消息流
  if (persistAck) {
    writeAck(
      input.userId,
      input.receptionSessionId,
      buildSuccessAck({
        rewrittenIntent,
        recommendedRole,
        recommendedNextStep,
        handoffId: handoff.id,
        ...(resolvedDepth ? { orchestrationDepth: resolvedDepth } : {}),
      }),
    );
  }

  return {
    triggered: true,
    handoffId: handoff.id,
    rewrittenIntent,
    recommendedRole,
    recommendedNextStep,
  };
}

// ─── 内部：写 reception 端的 assistant ack 消息 ─────────────────────────────

const FALLBACK_ACK_DEFERRED_ACTIVE_HANDOFF =
  '收到。当前已有任务在后台执行中，这条消息已记录；等当前任务收尾后我会自动继续处理，不需要你重复发送。';
const FALLBACK_ACK_ALREADY_RUNNING =
  '收到。当前任务已经在后台运行中，无需重复触发；完成后会自动通知你。';
const FALLBACK_ACK_ORCHESTRATION_IN_FLIGHT =
  '收到。上一条消息正在处理中，这条消息已记录，稍后会自动继续处理。';
const FALLBACK_ACK_NO_LLM = '收到。当前没有可用的辅助 LLM 配置，无法自动派发，请稍后重试。';
const FALLBACK_ACK_LLM_FAILED = '收到，但团队暂时没能接管这条需求：意图改写调用失败。';

/**
 * 路由 LLM 调用失败时写给用户的提示。
 *
 * 与「意图不明确」区分开：路由模型超时 / 鉴权失败 / 限流时，团队并没有真正
 * 判断用户意图，不能回一句「我需要更多信息」把责任推给用户。写成前端
 * `parseTeamRuntimeNotice` 可识别的结构化提示（标题 + 原因 + 下一步 + 技术详情）。
 */
function describeRouterFailure(error: string): string {
  const normalized = error.trim();
  if (normalized.length === 0) return '路由模型暂时不可用';
  if (/timeout|timed out|abort/i.test(normalized)) return '路由模型响应超时（8 秒）';
  if (/格式不匹配/.test(normalized)) return '路由模型返回格式异常';
  if (/401|403|unauthorized|forbidden|api[\s_-]*key|auth/i.test(normalized)) {
    return '路由模型鉴权失败，请检查 API Key 与权限配置';
  }
  if (/429|rate[\s_-]*limit|quota|insufficient/i.test(normalized)) {
    return '路由模型请求被限流或配额不足';
  }
  return '路由模型调用失败，请检查模型配置与网络';
}

function buildRouterFailureAck(error: string): string {
  return [
    '⚠️ 团队暂时没能接管这条需求：意图路由调用失败。',
    '',
    `**原因**：${describeRouterFailure(error)}`,
    '**下一步**：请稍后重试，或检查模型配置 / 网络 / 配额后重新发送。',
    '',
    `_技术详情：${error}_`,
  ].join('\n');
}

/**
 * 意图改写失败时的 ack：必须带真实原因 + 涉及模型 + 上游地址，并区分「重试有效 /
 * 无效」。不要退化成一句「请稍后重试」——对 401/403 这类配置类错误那是误导。
 */
function buildLlmFailureAck(input: {
  description: UpstreamErrorUserDescription;
  model: string;
  providerType?: string;
  apiBaseUrl: string;
}): string {
  const modelLabel = input.providerType
    ? `\`${input.model}\`（${input.providerType}）`
    : `\`${input.model}\``;
  const lines = [
    FALLBACK_ACK_LLM_FAILED,
    '',
    input.description.message,
    '',
    `_涉及模型：${modelLabel} @ ${describeUpstreamHost(input.apiBaseUrl)} · 重试是否有效：${
      input.description.retryable ? '是' : '否（需先修复配置）'
    }_`,
  ];
  return lines.join('\n');
}

/** 只暴露上游主机名（不泄漏路径与查询串），便于用户核对是哪家平台出的问题。 */
function describeUpstreamHost(apiBaseUrl: string): string {
  try {
    return new URL(apiBaseUrl).host;
  } catch {
    return apiBaseUrl;
  }
}

function buildSuccessAck(input: {
  rewrittenIntent: string;
  recommendedRole: string;
  recommendedNextStep: string;
  handoffId: string;
  orchestrationDepth?: OrchestrationDepth;
}): string {
  return [
    '已收到你的需求，团队开始接管。',
    '',
    ...(input.orchestrationDepth ? [describeOrchestrationDepth(input.orchestrationDepth), ''] : []),
    `**改写后的意图**：${input.rewrittenIntent}`,
    `**推荐起点角色**：${input.recommendedRole}`,
    `**下一步**：${input.recommendedNextStep}`,
    '',
    `_派发记录：handoff \`${input.handoffId.slice(0, 8)}\`_`,
  ].join('\n');
}

/**
 * T-17 深度可见：让用户知道本次按哪个深度执行、以及如何升级。
 * L1 走的是另一条快车道文案（见 buildFastLaneAck）。
 */
function describeOrchestrationDepth(depth: OrchestrationDepth): string {
  const label: Record<OrchestrationDepth, string> = {
    L0: 'L0（只读回答）',
    L1: 'L1（小改动直接执行）',
    L2: 'L2（同模块改动）',
    L3: 'L3（跨模块 / 高风险改动）',
  };
  return `**编排深度**：本次按 ${label[depth]} 执行。如需完整流程（规划 + 派发 + 双评审），回复「升级为完整流程」即可。`;
}

/** L1 快车道的可见说明：明确没有创建规划与派发，并给出升级入口。 */
function buildFastLaneAck(): string {
  return [
    '**编排深度**：本次按 L1（小改动直接执行）处理，未创建规划与派发。',
    '',
    '如需完整流程（规划 + 派发 + 双评审），回复「升级为完整流程」即可。',
  ].join('\n');
}

function writeAck(userId: string, sessionId: string, text: string): void {
  try {
    appendSessionMessageV2({
      sessionId,
      userId,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text }],
    });
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 写 ack 消息失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** 写一条带稳定请求键的 ack；同一 inbound 反复 defer/确认时只落一次。 */
function writeAckOnce(
  userId: string,
  sessionId: string,
  text: string,
  clientRequestId: string,
): void {
  try {
    const existing = getSessionMessageByRequestId({
      sessionId,
      userId,
      clientRequestId,
      role: 'assistant',
    });
    if (existing) {
      return;
    }
    appendSessionMessageV2({
      sessionId,
      userId,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text }],
      clientRequestId,
    });
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 写幂等 ack 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ─── 路径 D：resume 续接逻辑 ─────────────────────────────────────────────────

/**
 * 自动识别 reception 会话工作区 `.agentdocs/tasks.md` 的待办任务摘要。
 *
 * 供 interaction-agent 意图改写使用：新会话的数据库任务图可能为空，但工作区里
 * 已有上一轮规划留下的任务清单，改写时必须把它作为事实带入。
 */
async function loadWorkspaceSnapshotForReception(input: {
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

function workspacePlanningArtifactsReady(snapshot: WorkspaceTaskSnapshot | null): boolean {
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
async function buildRouteLlmContext(input: {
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
async function tryResumePreviousWork(input: {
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

// ─── L1.4 audit log（路由决策记录） ─────────────────────────────────────────

function logRouteDecision(userId: string, sessionId: string, route: RouteResult): void {
  try {
    dbSqliteRun(
      `INSERT INTO team_audit_logs (
         id,
         user_id,
         action,
         entity_type,
         entity_id,
         session_id,
         summary,
         detail,
         created_at
       )
       VALUES (?, ?, 'route_decision', 'session', ?, ?, ?, ?, datetime('now'))`,
      [
        randomUUID(),
        userId,
        sessionId,
        sessionId,
        `b.router: ${route.decision} (${route.decisionSource})`,
        JSON.stringify({
          decision: route.decision,
          decisionSource: route.decisionSource,
          reason: route.reason,
          ...(route.llmRawOutput ? { llmRawOutput: route.llmRawOutput.slice(0, 500) } : {}),
        }),
      ],
    );
  } catch {
    // audit log 写入失败不阻塞主流程
  }
}
