import { randomUUID } from 'node:crypto';
import type { FileDiffContent, RunEvent } from '@openAwork/shared';
import type { HandleStreamResult } from './stream-types.js';
import { WorkflowLogger, createRequestContext } from '@openAwork/logger';
import { resolveSessionRuntimePolicy } from '../session/session-runtime-policy.js';
import { isTerminatedChildSession } from '../session/child-session-terminal-guard.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import { isBotSessionMetadata } from '../tools/bot-tools.js';
import {
  resolveSessionWorkspacePath,
  resolveSessionWorkspaceResolution,
} from '../session/session-workspace-resolution.js';
import { resolveFrozenWorkspaceContext } from '../session/workspace-context-snapshot.js';
import { resolveFrozenTeamInstructionStack } from '../session/team-instruction-snapshot.js';
import {
  assembleStreamToolSurface,
  resolveRoundSkillContext,
  resolveRoundThinkingSelection,
} from './stream-round-context.js';
import { buildDynamicOrchestratorPrompt } from '../agent/dynamic-agent-prompt-builder.js';
import { detectActiveCommandContext } from '../tools/command-templates.js';
import {
  loadDynamicToolsForWorkspace,
  type DynamicToolEntry,
} from '../tools/dynamic-tool-loader.js';
import { resolveUnboundSessionWorkspaceFallback } from '../workspace/workspace-safety.js';
import {
  appendSessionMessageV2 as appendSessionMessage,
  listSessionMessagesV2 as listSessionMessages,
  rejectToolPermission,
} from '../message/message-v2-adapter.js';
import {
  publishSessionRunEvent,
  subscribeSessionRunEvents,
} from '../session/session-run-events.js';
import { persistSessionFileDiffs } from '../session/session-file-diff-store.js';
import {
  collectFileDiffsFromToolOutput,
  mergeFileDiffs,
  traceFileDiffs,
} from '../tools/modified-files-summary.js';
import { reconcileResumedTaskChildSession } from '../tools/tool-sandbox.js';
import { buildToolResultContent, buildToolResultRunEvent } from '../tools/tool-result-contract.js';
import {
  buildCodeIntelToolGuidance,
  ORCHESTRATOR_AGENT_IDS,
  YOLO_MODE_SYSTEM_PROMPT,
} from './stream-system-prompts.js';
import { resolveDialogueModePromptForRequest } from '../prompt/resolve-dialogue-mode-prompt.js';
import { buildToolDisciplineSections } from '../prompt/tool-sections.js';
import { calculateTokenUsageCost, KeywordDetectorImpl } from '@openAwork/agent-core';
import { buildCapabilityContext } from './capabilities.js';
import { filterPluginControlledToolsForUser } from '../plugin/builtin-groups.js';
import {
  type ApprovedPermissionResumePayload,
  type BlockedToolCallResumeEntry,
  type StreamRequest,
  buildRouteOnlyUpstreamSummary,
  buildWorkspaceContext,
  createRunEventMeta,
  buildStreamToolObservability,
  createStreamExecutionContext,
  createTaskRuntimeGuardContext,
  createToolResultRequestId,
  executeToolCalls,
  finishTerminalInstructionTurn,
  getEnabledTools,
  handleStreamRequest,
  isWebSearchEnabled,
  loadSessionContext,
  loadSessionUser,
  resolveStreamInteractionModes,
  resolveStreamRequestUpstreamRetry,
  resolveStreamModelRoute,
  setPersistedSessionStateStatus,
  streamRequestSchema,
} from './stream.js';
import { buildStreamUsageChunk } from './stream-usage-event.js';
import {
  deferBlockedToolCalls,
  replayBlockedToolCalls,
  resolveBlockedCallsToTopLevel,
  type ResumedToolResult,
} from './blocked-tool-call-resume.js';
import { publishTeamUsageEvent } from './stream-team-events.js';
import {
  clearInFlightStreamRequest,
  clearRuntimeExecutionHandle,
  getAnyInFlightStreamRequestForSession,
  registerInFlightStreamRequest,
  registerRuntimeExecutionHandle,
} from './stream-cancellation.js';
import { persistMonthlyUsageRecord } from '../session/usage-records-store.js';
import { sqliteGet } from '../infra/db.js';
import {
  COMPACTION_SETTINGS_KEY,
  readCompactionSettings,
} from '../compaction/compaction-policy.js';
import { recordRoundUsageFromUsage } from '../compaction/adaptive-compaction-signal.js';
import {
  triggerOverflowCompaction,
  triggerProactiveCompaction,
} from '../compaction/auto-compaction-trigger.js';
import { runModelRound, MAX_CONTINUATION_ROUNDS } from './stream-model-round.js';
import {
  hasPendingSessionInteraction,
  resolveSessionInteractionStateUpdate,
} from '../session/session-runtime-state.js';
import {
  autoExtractMemoriesForRequest,
  buildMemoryBlockForSession,
} from '../memory/memory-runtime.js';
import { buildTeamInstructionStack } from '../team/team-instruction-stack.js';
import {
  buildTeamResumeSystemPrompt,
  buildTeamUserFacingStatusPrompt,
  clearInternalTeamResumeRequest,
  getInternalTeamResumeRootSessionId,
  rememberInternalTeamResumeRequest,
  resolveTeamRootSessionId,
} from '../team/team-resume-context.js';
import {
  appendTeamDynamicInstructionBlocks,
  resolveTeamSessionRoleLayer,
} from '../handoff/capability/apply-team-layer-tools.js';
import {
  clearSessionRuntimeThread,
  SESSION_RUNTIME_THREAD_HEARTBEAT_MS,
  touchSessionRuntimeThread,
  upsertSessionRuntimeThread,
} from '../session/session-runtime-thread-store.js';
import {
  buildCompanionPrompt,
  loadCompanionSettingsForUser,
} from '../workspace/companion-settings.js';
import type { DialogueMode, InputImageContent } from '@openAwork/shared';
import { logGatewayWarn } from '../infra/gateway-logger.js';

export function resolveBlockedCalls(
  payload: ApprovedPermissionResumePayload,
): BlockedToolCallResumeEntry[] {
  if (payload.blockedToolCalls && payload.blockedToolCalls.length > 0) {
    return payload.blockedToolCalls;
  }
  return [
    {
      toolCallId: payload.toolCallId,
      toolName: payload.toolName,
      rawInput: payload.rawInput,
    },
  ];
}

/**
 * True when the paused turn already produced a continuation (a later message
 * exists after the assistant message that owns `anchorCallId`).
 *
 * Tool results attach as parts of that assistant message, so appending a resumed
 * result does not itself create a newer message — only a real follow-up round
 * does. This is the opencode-aligned "never replay a round that already ran"
 * guard: a late sibling approval must append in place instead of re-running the
 * model round from `nextRound`, which could leave stale rounds in the transcript.
 */
function hasTurnContinuationAfterPause(input: {
  anchorCallId: string;
  sessionId: string;
  userId: string;
}): boolean {
  const messages = listSessionMessages({ sessionId: input.sessionId, userId: input.userId });
  const anchorIndex = messages.findIndex(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((part) => {
        const toolCallId = (part as { toolCallId?: string }).toolCallId;
        if (typeof toolCallId !== 'string' || toolCallId.length === 0) return false;
        // 嵌套子调用的 toolCallId 形如 `<父调用 id>:<index>` / `<父调用 id>:code:<index>`：
        // 续跑锚点必须回落到顶层父调用，否则并发审批的迟到载荷会被误判成「尚无续跑」。
        return toolCallId === input.anchorCallId || input.anchorCallId.startsWith(`${toolCallId}:`);
      }),
  );
  if (anchorIndex === -1) return false;
  // 仅工具结果落库（role='tool'）不算模型续跑；真正的续跑一定产生后续的
  // assistant / user / system 消息。避免把刚重放出来的 tool_result 误判成续跑。
  return messages.slice(anchorIndex + 1).some((message) => message.role !== 'tool');
}

/**
 * Derive the next model round from the persisted transcript instead of trusting
 * the round stored on the pending payload.
 *
 * Intermediate assistant messages are keyed `${clientRequestId}:assistant:<n>`
 * (`createIntermediateAssistantRequestId`), so the next round is `max(n) + 1`.
 * `fallbackRound` (the payload's `nextRound`, captured as `round + 1` at pause
 * time) is only used when no intermediate round is recoverable, which keeps the
 * behaviour identical on the normal path while removing the round-replay class
 * of bug when a continuation already exists.
 */
export function deriveResumeRound(input: {
  clientRequestId: string;
  fallbackRound: number;
  sessionId: string;
  userId: string;
}): number {
  const prefix = `${input.clientRequestId}:assistant:`;
  let maxRound = 0;
  for (const message of listSessionMessages({
    sessionId: input.sessionId,
    userId: input.userId,
  })) {
    const value = (message as { clientRequestId?: string }).clientRequestId;
    if (typeof value !== 'string' || !value.startsWith(prefix)) continue;
    const parsed = Number.parseInt(value.slice(prefix.length), 10);
    if (Number.isFinite(parsed) && parsed > maxRound) {
      maxRound = parsed;
    }
  }
  return maxRound > 0 ? maxRound + 1 : input.fallbackRound;
}

/**
 * 续跑等待同会话在途流让出执行权的上限 / 轮询间隔。
 *
 * 暂停（paused）现在不再是前端意义上的「禁止发送」：用户在等待审批 / 回答问题期间
 * 可以继续发消息，那条新消息会正常起一轮流。等用户随后点批准 / 提交回答时，该轮
 * 可能仍在跑——旧实现此时直接抛 `Another request is already running for this
 * session.`，用户看到的就是「审批点了没反应」（且挂起请求要等 10 分钟僵尸回收才
 * 消失）。改为有界等待：占用方收尾后立刻续跑，语义上等价于「排队生效」。
 *
 * 上限刻意取 5 分钟——足够覆盖最长的一轮正常生成，又远小于挂起交互的 10 分钟
 * 僵尸判定，超时后仍回落旧行为（抛错 + 状态收敛），不引入新的永久挂起形态。
 */
const RESUME_IN_FLIGHT_WAIT_TIMEOUT_MS = 5 * 60 * 1000;
const RESUME_IN_FLIGHT_WAIT_POLL_MS = 250;

/**
 * 等待同会话的其它在途流让出执行权。
 *
 * 返回 `true` = 执行权已空出（或本来就空着）；`false` = 超过等待上限。
 *
 * 两条唤醒路径，缺一不可：
 *   - **await 占用方的 `execution`**（主路径）：占用方跑完的瞬间即可继续，不必等满
 *     一个轮询周期。`execution` 可能 reject（被取消 / 上游报错），必须吞掉——我们要的
 *     只是「它结束了」这个信号，不是它的结果。
 *   - **定时轮询**（兜底）：`execution` 已 settled 但条目尚未被占用方的 `finally`
 *     清掉时（两个 continuation 的先后不确定），再 await 同一个已 settled 的 Promise
 *     会立刻返回，形成紧循环空转。因此同一个占用方只 await 一次，之后退化成定时轮询，
 *     等它的 `clearInFlightStreamRequest` 把条目摘掉。
 *
 * 只观测内存中的 in-flight 注册表，不引入持久化状态：进程重启后本来也没有需要
 * 续跑的挂起轮次。
 */
async function waitForSessionStreamSlot(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): Promise<boolean> {
  const deadline = Date.now() + RESUME_IN_FLIGHT_WAIT_TIMEOUT_MS;
  let awaitedOccupantKey: string | null = null;
  for (;;) {
    const occupant = getAnyInFlightStreamRequestForSession({
      excludeClientRequestId: input.clientRequestId,
      sessionId: input.sessionId,
      userId: input.userId,
    });
    if (!occupant) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }

    const occupantKey = `${occupant.clientRequestId}:${occupant.startedAt}`;
    if (occupantKey !== awaitedOccupantKey) {
      awaitedOccupantKey = occupantKey;
      await occupant.execution.catch(() => undefined);
      continue;
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, RESUME_IN_FLIGHT_WAIT_POLL_MS);
    });
  }
}

async function continueFromApprovedToolResult(input: {
  replayCalls?: BlockedToolCallResumeEntry[];
  dialogueModeAfterApproval?: DialogueMode;
  /** true：只落库已答复的工具结果并收敛会话状态，不继续拉起模型轮次。 */
  skipModelRound?: boolean;
  initialToolResults: Array<{
    attachments?: InputImageContent[];
    isError: boolean;
    output: unknown;
    toolCallId: string;
    toolName: string;
  }>;
  payload: ApprovedPermissionResumePayload;
  resumedAfterApproval?: boolean;
  sessionId: string;
  userId: string;
}): Promise<{ pendingInteraction: boolean; statusCode: number; skippedContinuation?: boolean }> {
  const sessionContext = loadSessionContext(input.sessionId, input.userId);
  if (!sessionContext) {
    throw new Error('目标会话不存在。');
  }

  const savedRequest = streamRequestSchema.parse(input.payload.requestData);
  const requestData = resolveStreamRequestUpstreamRetry({
    metadataJson: sessionContext.metadataJson,
    requestData: input.dialogueModeAfterApproval
      ? { ...savedRequest, dialogueMode: input.dialogueModeAfterApproval }
      : savedRequest,
    userId: input.userId,
  });
  const settingsRow = sqliteGet<{ value: string }>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`,
    [input.userId, COMPACTION_SETTINGS_KEY],
  );
  let storedSettings: unknown;
  if (settingsRow?.value) {
    try {
      storedSettings = JSON.parse(settingsRow.value) as unknown;
    } catch {
      storedSettings = undefined;
    }
  }
  const compactionSettings = readCompactionSettings(storedSettings);

  const runId = randomUUID();
  const eventSequence = { value: 1 };
  // Permission-approval resume runs without an open WS/SSE — clients consume
  // events through the /stream/attach endpoint instead. Use publish (persist
  // + broadcast) so attach subscribers receive live events; the local
  // session-run-events subscription below only reacts to interaction-state
  // event types, so broadcasting other chunks here is a no-op for it.
  const writeChunk = (chunk: RunEvent) => {
    publishSessionRunEvent(input.sessionId, chunk, {
      clientRequestId: input.payload.clientRequestId,
    });
  };
  const route = await resolveStreamModelRoute({
    metadataJson: sessionContext.metadataJson,
    requestData,
    userId: input.userId,
  });
  const workspaceCtx = await resolveFrozenWorkspaceContext({
    sessionId: input.sessionId,
    userId: input.userId,
    workspacePath: resolveSessionWorkspacePath({
      metadataJson: sessionContext.metadataJson,
      sessionId: input.sessionId,
      userId: input.userId,
    }),
    build: () =>
      buildWorkspaceContext(sessionContext.metadataJson, {
        sessionId: input.sessionId,
        userId: input.userId,
      }),
  });
  const sessionMeta = parseSessionMetadataJson(sessionContext.metadataJson);
  // 来源托管会话（渠道 / 定时任务）**没有**对话模式：本路径（审批续跑 / 后台派遣）的取值
  // 此前只用 `requestData.dialogueMode`，而 `/stream` 走 `resolveStreamInteractionModes`
  // 的「请求级 > metadata」回落。两者不同源会导致同一个会话在恢复轮与正常轮拿到不同的
  // 对话模式：请求未带 dialogueMode 时恢复正常轮丢失 metadata 里的模式（澄清只读白名单
  // 与模式提示词都不生效），请求误带时来源会话又会踩注入「澄清」的坑。
  // 现统一经 `resolveStreamInteractionModes` 解析（`stream.ts:1039` 同源），来源会话归零
  // 语义由该函数内部的 `isSourceManagedSessionMetadata` 分支保证，无需在此重复判定。
  // 一次解析同时取 dialogueMode 与 yoloMode，避免两处独立投影漂移。
  const interactionModes = await resolveStreamInteractionModes({
    metadataJson: sessionContext.metadataJson,
    requestData,
    userId: input.userId,
    sessionId: input.sessionId,
  });
  const effectiveDialogueMode = interactionModes.dialogueMode;
  const runtimePolicy = resolveSessionRuntimePolicy(sessionMeta);
  const roleLayerForTools = resolveTeamSessionRoleLayer(sessionContext.roleLayer);

  // 思考档位必须与正常轮（`routes/stream.ts`）同源解析：`thinkingLanguagePrompt` 是
  // stable system 的一个槽位，续跑轮解析出不同档位就会让这个槽位翻转，整段
  // prompt-cache 前缀失效。续跑不是用户轮，只读不写（落库只在正常轮做）。
  const thinkingSelection = resolveRoundThinkingSelection({
    userId: input.userId,
    metadataJson: sessionContext.metadataJson,
    roleLayer: roleLayerForTools,
    requestData,
  });
  if (thinkingSelection.thinkingEnabled !== undefined) {
    requestData.thinkingEnabled = thinkingSelection.thinkingEnabled;
  }
  if (thinkingSelection.reasoningEffort !== undefined) {
    requestData.reasoningEffort =
      thinkingSelection.reasoningEffort as StreamRequest['reasoningEffort'];
  }

  const resumedUser = loadSessionUser(input.sessionId, input.userId);
  const companionPrompt = resumedUser
    ? buildCompanionPrompt(
        // 用**生效**的 Agent（含会话绑定回退）：请求不带 agentId 的续跑轮否则会命中
        // 另一份 companion 配置，与正常轮拿到不一样的提示词字节。
        loadCompanionSettingsForUser(
          resumedUser.sub,
          resumedUser.email,
          route.effectiveAgentId ?? requestData.agentId,
        ),
        requestData.message,
      )
    : null;
  const capabilityContext = runtimePolicy.includeCapabilityContext
    ? buildCapabilityContext(input.userId, input.sessionId)
    : null;
  const detector = new KeywordDetectorImpl();
  const detection = detector.detect(requestData.message);
  const injectedPrompt = detection.injectedPrompt ?? null;
  const dialogueModePrompt = resolveDialogueModePromptForRequest({
    userId: input.userId,
    dialogueMode: effectiveDialogueMode,
    effectiveAgentId: route.effectiveAgentId,
  });
  // YOLO 档位复用上方同一次 `resolveStreamInteractionModes` 解析（请求 permissionMode 规范键
  // > 请求 yoloMode 旧布尔 > 会话 metadata 解析结果），避免两条入口的投影漂移。
  const yoloModePrompt = interactionModes.yoloMode ? YOLO_MODE_SYSTEM_PROMPT : null;
  // 动态编排器提示词 / 命令模板：与正常轮同源（前者是纯函数，后者只读会话 metadata），
  // 漏传就会让 stable / dynamic system 段在审批前后少两块内容，前缀整段失效。
  const dynamicAgentPrompt = ORCHESTRATOR_AGENT_IDS.has(route.effectiveAgentId ?? '')
    ? buildDynamicOrchestratorPrompt()
    : null;
  const commandContext = detectActiveCommandContext(sessionContext.metadataJson);
  const webSearchEnabled =
    requestData.webSearchEnabled ?? isWebSearchEnabled(sessionContext.metadataJson);

  // 技能上下文 + 工具面组装与正常轮走同一实现（`stream-round-context.ts`）。
  // 两条入口各写一遍就会漂移，而漂移的代价是同一个会话在相邻两次请求里拿到不同的
  // `tools` / stable system 字节 —— 上游 prompt-cache 前缀整段失效（现场：点一次
  // 「批准」之后 fresh input 暴涨），且没有任何测试会失败。
  const { effectiveSkills, pinnedSkillsPrompt } = resolveRoundSkillContext({
    userId: input.userId,
    sessionId: input.sessionId,
    metadataJson: sessionContext.metadataJson,
    sessionMeta,
    includePinnedSkillsPrompt: runtimePolicy.includePinnedSkillsPrompt,
  });
  const dynamicToolDefs: DynamicToolEntry[] = runtimePolicy.includeDynamicWorkspaceTools
    ? await loadDynamicToolsForWorkspace(
        resolveSessionWorkspacePath({
          metadataJson: sessionContext.metadataJson,
          sessionId: input.sessionId,
          userId: input.userId,
        }) ?? resolveUnboundSessionWorkspaceFallback(),
        input.sessionId,
      ).catch((error: unknown) => {
        logGatewayWarn(
          `[stream-runtime] 动态工作区工具加载失败（忽略，不阻塞）：${error instanceof Error ? error.message : String(error)}`,
        );
        return [] as DynamicToolEntry[];
      })
    : [];

  const baseTools = filterPluginControlledToolsForUser(
    getEnabledTools(webSearchEnabled, {
      effectiveSkills,
      // Per-turn model-aware tool filter（与正常轮同源）：GPT-5 世代用 `patch`，
      // 其余模型用 `edit / multi_edit / write`。
      modelId: route.model,
      includeBotTools: isBotSessionMetadata(sessionMeta),
    }),
    input.userId,
  );

  const { enabledTools, visibleToolNames, flatMcpToolsEnabled, toolCatalogPrompt } =
    await assembleStreamToolSurface({
      userId: input.userId,
      sessionId: input.sessionId,
      metadataJson: sessionContext.metadataJson,
      sessionMeta,
      roleLayer: roleLayerForTools,
      runtimePolicy,
      baseTools,
      dynamicToolDefs,
      deferToolLoading: route.deferToolLoading === true || sessionMeta['deferToolLoading'] === true,
    });
  const enabledToolNames = new Set(visibleToolNames);
  const lspGuidance =
    runtimePolicy.includeLspGuidance && effectiveDialogueMode !== undefined
      ? buildCodeIntelToolGuidance(enabledToolNames, {
          clarify: effectiveDialogueMode === 'clarify',
        })
      : null;
  const turnFileDiffs = new Map<string, FileDiffContent>();
  const abortController = new AbortController();
  const taskRuntimeGuardContext = createTaskRuntimeGuardContext(sessionContext.metadataJson);
  const memoryBlock = buildMemoryBlockForSession(input.userId, sessionContext.metadataJson);

  // 260515-team-phase-a · T-06：构建 7 层团队指令栈（resume 路径）
  const teamWorkspaceIdForStack =
    typeof sessionMeta['teamWorkspaceId'] === 'string' ? sessionMeta['teamWorkspaceId'] : null;
  // 递归解析 workingDirectory：子 session 可能没有直接设置 workingDirectory，
  // 需要通过 DB 列 team_parent_session_id 向上查找父 session 链。
  const workspaceResolutionForStack = resolveSessionWorkspaceResolution({
    metadataJson: sessionContext.metadataJson,
    sessionId: input.sessionId,
    userId: input.userId,
  });
  const workingDirectoryForStack = workspaceResolutionForStack?.path ?? null;
  const roleLayerForStack = roleLayerForTools;
  // 与正常轮共用同一份会话级冻结：这一段进 stable system 前缀，而它读的
  // `.agentdocs/*` / `user_memory_md` / workspace knowledge 在会话内会被改动。
  // ForceApply 的 cache-breaker tag 推进时快照会失效——那正是它存在的目的。
  const teamInstructionStackResult = await resolveFrozenTeamInstructionStack({
    sessionId: input.sessionId,
    userId: input.userId,
    workspacePath: workingDirectoryForStack,
    teamWorkspaceId: teamWorkspaceIdForStack,
    roleLayer: roleLayerForStack,
    build: () =>
      buildTeamInstructionStack({
        userId: input.userId,
        workspaceRoot: workingDirectoryForStack,
        workspaceRemote: workspaceResolutionForStack?.remote === true,
        teamWorkspaceId: teamWorkspaceIdForStack,
        roleLayer: roleLayerForStack,
      }).then((result) => result.stableBlock),
  });
  const teamInstructionStack = appendTeamDynamicInstructionBlocks({
    stableBlock: teamInstructionStackResult.stableBlock,
    roleLayer: roleLayerForStack,
    teamRosterManifest:
      typeof sessionMeta['teamRosterManifest'] === 'string'
        ? sessionMeta['teamRosterManifest']
        : null,
    enabledToolNames,
  });
  const teamResumeRootSessionId = getInternalTeamResumeRootSessionId({
    clientRequestId: requestData.clientRequestId,
    sessionId: input.sessionId,
    userId: input.userId,
  });
  const teamResumePrompt = teamResumeRootSessionId
    ? await buildTeamResumeSystemPrompt({
        rootSessionId: teamResumeRootSessionId,
        userId: input.userId,
      })
    : null;
  const teamStatusRootSessionId =
    teamResumeRootSessionId ??
    resolveTeamRootSessionId({
      metadataJson: sessionContext.metadataJson,
      sessionId: input.sessionId,
      userId: input.userId,
    });
  const teamStatusPrompt = teamStatusRootSessionId
    ? await buildTeamUserFacingStatusPrompt({
        rootSessionId: teamStatusRootSessionId,
        userId: input.userId,
      })
    : null;

  const wl = new WorkflowLogger();
  const ctx = createRequestContext(
    'INTERNAL',
    `/sessions/${input.sessionId}/stream/resume`,
    {},
    'local',
  );

  const execution = (async (): Promise<{
    pendingInteraction: boolean;
    statusCode: number;
    skippedContinuation?: boolean;
  }> => {
    let shouldKeepPausedState = false;
    const runtimeThreadStartedAt = Date.now();
    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'running',
      userId: input.userId,
    });
    upsertSessionRuntimeThread({
      clientRequestId: input.payload.clientRequestId,
      heartbeatAtMs: runtimeThreadStartedAt,
      sessionId: input.sessionId,
      startedAtMs: runtimeThreadStartedAt,
      userId: input.userId,
    });
    const runtimeThreadHeartbeat = setInterval(() => {
      // Heartbeat is a best-effort liveness ping. A transient SQLite error
      // here must not throw out of the timer callback as an uncaught
      // exception — the next tick simply retries.
      try {
        touchSessionRuntimeThread({
          clientRequestId: input.payload.clientRequestId,
          sessionId: input.sessionId,
          userId: input.userId,
        });
      } catch (err) {
        logGatewayWarn(
          '[stream-runtime] runtime-thread heartbeat failed',
          err instanceof Error ? err.message : String(err),
        );
      }
    }, SESSION_RUNTIME_THREAD_HEARTBEAT_MS);

    // Every exit path between here and the `finally` below must run the runtime
    // thread teardown: two early returns (residual pending gate / turn-continuation
    // guard) used to sit outside the try, leaking the heartbeat interval and
    // leaving a stale `session_runtime_thread` row behind.
    let unsubscribeSessionEvents: (() => void) | undefined;
    try {
      // 用户在暂停期间可能已经发过一条新消息（暂停不再禁用输入框），那轮流此时可能
      // 仍在跑。旧实现直接抛错，等价于「审批点了没反应」；现在排队等待其让出执行权。
      // 超时才回落旧行为，避免把一次点击变成永久挂起。
      if (
        !(await waitForSessionStreamSlot({
          clientRequestId: input.payload.clientRequestId,
          sessionId: input.sessionId,
          userId: input.userId,
        }))
      ) {
        throw new Error('Another request is already running for this session.');
      }

      // 等待期间占用方可能已把会话收尾成 idle/paused（它的 done / finally 都会写
      // state_status）。此刻执行权已空出、本轮马上要跑，必须把 running 重新断言回去，
      // 否则前端会在这段时间里看到「空闲」而误判可停止，并且续跑输出没有 running
      // 状态兜底。
      setPersistedSessionStateStatus({
        sessionId: input.sessionId,
        status: 'running',
        userId: input.userId,
      });

      // Append every resumed tool result (the blocked call plus any held-back
      // siblings), in `tool_use` order.
      //
      // We intentionally DO NOT truncate messages after these results: sibling
      // results produced during the pause turn were written earlier in the
      // transcript, while the resumed call's own result message already exists
      // (deterministic `createToolResultRequestId` + `replaceExisting`). Truncating
      // after that (older) message id would silently delete the siblings' results.
      // Idempotency for retried resumes comes from the deterministic
      // clientRequestId keying instead of transcript truncation.
      const persistResult = async (initialToolResult: ResumedToolResult): Promise<void> => {
        const observability =
          input.payload.observability ??
          buildStreamToolObservability({
            metadataJson: sessionContext.metadataJson,
            presentedToolName: initialToolResult.toolName,
          });
        const resumedFileDiffs = traceFileDiffs({
          clientRequestId: input.payload.clientRequestId,
          diffs: collectFileDiffsFromToolOutput(initialToolResult.output),
          observability,
          requestId: createToolResultRequestId(
            input.payload.clientRequestId,
            initialToolResult.toolCallId,
          ),
          toolCallId: initialToolResult.toolCallId,
          toolName: initialToolResult.toolName,
        });

        appendSessionMessage({
          sessionId: input.sessionId,
          userId: input.userId,
          role: 'tool',
          content: [
            buildToolResultContent({
              toolCallId: initialToolResult.toolCallId,
              toolName: initialToolResult.toolName,
              sessionId: input.sessionId,
              clientRequestId: input.payload.clientRequestId,
              output: initialToolResult.output,
              isError: initialToolResult.isError,
              ...(initialToolResult.attachments
                ? { attachments: initialToolResult.attachments }
                : {}),
              fileDiffs: resumedFileDiffs,
              resumedAfterApproval: input.resumedAfterApproval === true,
              observability,
            }),
          ],
          clientRequestId: createToolResultRequestId(
            input.payload.clientRequestId,
            initialToolResult.toolCallId,
          ),
          replaceExisting: true,
        });

        writeChunk(
          buildToolResultRunEvent({
            toolCallId: initialToolResult.toolCallId,
            toolName: initialToolResult.toolName,
            clientRequestId: input.payload.clientRequestId,
            output: initialToolResult.output,
            isError: initialToolResult.isError,
            ...(initialToolResult.attachments
              ? { attachments: initialToolResult.attachments }
              : {}),
            fileDiffs: resumedFileDiffs,
            resumedAfterApproval: input.resumedAfterApproval === true,
            observability,
            eventMeta: createRunEventMeta(runId, eventSequence),
          }),
        );
        mergeFileDiffs(turnFileDiffs, resumedFileDiffs);
        if (resumedFileDiffs.length > 0) {
          await persistSessionFileDiffs({
            sessionId: input.sessionId,
            userId: input.userId,
            clientRequestId: input.payload.clientRequestId,
            requestId: createToolResultRequestId(
              input.payload.clientRequestId,
              initialToolResult.toolCallId,
            ),
            toolName: initialToolResult.toolName,
            toolCallId: initialToolResult.toolCallId,
            observability,
            diffs: resumedFileDiffs,
          });
        }
      };
      for (const result of input.initialToolResults) await persistResult(result);

      const replayCalls = input.replayCalls ?? [];
      // 迟到回答的旧调用既不能执行，也不能转移到新轮次的待决交互。
      // 权限批准仍保留执行已获批调用的语义。
      if (
        input.resumedAfterApproval === true ||
        !hasTurnContinuationAfterPause({
          anchorCallId: input.payload.toolCallId,
          sessionId: input.sessionId,
          userId: input.userId,
        })
      ) {
        if (input.skipModelRound === true && replayCalls.length > 0) {
          // 团队方案审批只批准方案，不执行审批前同批被阻塞的其它工具调用；
          // 落错误结果保持 transcript 完整（避免留下无结果的 tool_call）。
          for (const { toolCallId, toolName } of replayCalls) {
            await persistResult({
              isError: true,
              output:
                '方案审批仅批准方案，审批前同批的其它工具调用未执行；如需执行请由实施任务重新发起。',
              toolCallId,
              toolName,
            });
          }
        } else if (input.dialogueModeAfterApproval && replayCalls.length > 0) {
          // 方案审批只批准方案。切换前的兄弟调用不得借新模式重放或转交另一项待决交互。
          const completedCallIds = new Set(
            listSessionMessages(input).flatMap((message) =>
              message.content.flatMap((part) =>
                part.type === 'tool_result' && !part.pendingPermissionRequestId && !part.isError
                  ? [part.toolCallId]
                  : [],
              ),
            ),
          );
          for (const { toolCallId, toolName } of replayCalls) {
            if (completedCallIds.has(toolCallId)) continue;
            await persistResult({
              isError: true,
              output: '模式切换前的工具调用未执行；如仍需要，请在编程模式下重新发起。',
              toolCallId,
              toolName,
            });
          }
        } else if (hasPendingSessionInteraction(input.sessionId)) {
          deferBlockedToolCalls({ calls: replayCalls, sessionId: input.sessionId });
        } else {
          await replayBlockedToolCalls({
            ...input,
            calls: replayCalls,
            onResult: persistResult,
            signal: abortController.signal,
          });
        }
      }

      // 团队方案审批（ExitPlanMode 批准后自动进入实施编排）：只把已答复的
      // 工具结果落库（清除历史里的 pending 标记、让界面显示批准结果），不再
      // 续跑接待模型——真正的实施由 orchestrateReceptionInput 创建的 handoff 接手。
      if (input.skipModelRound === true) {
        const pendingInteraction = hasPendingSessionInteraction(input.sessionId);
        setPersistedSessionStateStatus({
          sessionId: input.sessionId,
          status: pendingInteraction ? 'paused' : 'idle',
          userId: input.userId,
        });
        wl.flush(ctx, 200);
        return { pendingInteraction, statusCode: 200, skippedContinuation: true };
      }

      // 权限和提问共用续跑入口。只要还有 pending/deciding 交互，就先保存
      // 已完成的工具结果并保持暂停，不能把尚未回答的问题交给模型继续推断。
      if (hasPendingSessionInteraction(input.sessionId)) {
        writeChunk({
          type: 'done',
          stopReason: 'tool_permission',
          upstreamSummary: buildRouteOnlyUpstreamSummary(route, 'tool_permission'),
          ...createRunEventMeta(runId, eventSequence),
        });
        setPersistedSessionStateStatus({
          sessionId: input.sessionId,
          status: 'paused',
          userId: input.userId,
        });
        wl.flush(ctx, 200);
        return { pendingInteraction: true, statusCode: 200 };
      }

      // opencode-aligned: if this turn already continued past the pause, a late
      // sibling approval only appends its result in place. Re-running the model
      // round from `nextRound` would replay rounds that already ran and could
      // leave stale transcript entries behind.
      if (
        hasTurnContinuationAfterPause({
          anchorCallId: input.payload.toolCallId,
          sessionId: input.sessionId,
          userId: input.userId,
        })
      ) {
        setPersistedSessionStateStatus({
          sessionId: input.sessionId,
          status: 'idle',
          userId: input.userId,
        });
        wl.flush(ctx, 200);
        return { pendingInteraction: false, statusCode: 200, skippedContinuation: true };
      }

      unsubscribeSessionEvents = subscribeSessionRunEvents(input.sessionId, (event) => {
        if (
          event.type === 'question_asked' ||
          event.type === 'permission_asked' ||
          event.type === 'permission_replied' ||
          event.type === 'question_replied'
        ) {
          const stateUpdate = resolveSessionInteractionStateUpdate(event);
          shouldKeepPausedState = stateUpdate.shouldKeepPausedState;
          setPersistedSessionStateStatus({
            sessionId: input.sessionId,
            status: stateUpdate.status,
            userId: input.userId,
          });
        }
      });

      let syntheticContinuationPrompt: string | undefined;
      let previousRoundUsedTools = false;
      const resumeStartRound = deriveResumeRound({
        clientRequestId: input.payload.clientRequestId,
        fallbackRound: input.payload.nextRound,
        sessionId: input.sessionId,
        userId: input.userId,
      });
      for (let round = resumeStartRound; ; round += 1) {
        const result = await runModelRound({
          clientRequestId: input.payload.clientRequestId,
          enabledTools,
          eventSequence,
          requestData,
          round,
          route,
          runId,
          signal: abortController.signal,
          sessionContext,
          sessionId: input.sessionId,
          transport: 'SSE',
          turnFileDiffs,
          userId: input.userId,
          wl,
          ctx,
          compactionAutoEnabled: compactionSettings.auto,
          compactionBuffer: compactionSettings.buffer,
          workspaceCtx,
          injectedPrompt,
          capabilityCatalogPrompt: capabilityContext,
          lspGuidance,
          // 工具使用纪律章节（与正常轮同源）：按本轮最终可见工具集生成。
          toolUsageSectionsPrompt: buildToolDisciplineSections(enabledToolNames),
          dialogueModePrompt,
          // 与工具面同源（`effectiveDialogueMode` 来自 `resolveStreamInteractionModes`）：
          // 后台续跑同样要按本轮实际模式决定是否注入 PTC 指导。
          dialogueMode: effectiveDialogueMode,
          yoloModePrompt,
          companionPrompt,
          // 与正常轮同源的三块动态段：漏传会让审批前后的 system 段不一致，
          // 整段 prompt-cache 前缀在续跑时失效。
          dynamicAgentPrompt,
          commandContext: commandContext?.instruction ?? null,
          pinnedSkillsPrompt,
          flatMcpToolsEnabled,
          toolCatalogPrompt,
          memoryBlock,
          teamInstructionStack,
          teamResumePrompt,
          teamStatusPrompt,
          ...(round === resumeStartRound || previousRoundUsedTools
            ? {
                beforeUpstreamCall: async (renderedMessageTokens, requestPrefix) => {
                  const proactiveResult = await triggerProactiveCompaction({
                    userId: input.userId,
                    sessionId: input.sessionId,
                    metadataJson: sessionContext.metadataJson,
                    clientRequestId: input.payload.clientRequestId,
                    runId,
                    route,
                    compactionSettings,
                    signal: abortController.signal,
                    round,
                    lastRoundUsage: { inputTokens: renderedMessageTokens },
                    requestPrefix,
                    requestKind: 'conversation',
                  });
                  sessionContext.metadataJson = proactiveResult.metadataJson;
                  return proactiveResult.triggered || proactiveResult.historyChanged === true;
                },
              }
            : {}),
          syntheticContinuationPrompt,
          /**
           * **轮次号由 `runModelRound` 的唯一出口注入（见其 `buildClientChunk`）。**
           *
           * 这里曾经自己包一层（`chunk.type === 'text_delta' || 'thinking_delta'` 时补上
           * `round`，其余原样透传）：回答续跑走的是本文件、而不是 `stream.ts` 的轮次
           * 循环，所以当时必须单独补。但那样「哪些路径带 `round`」取决于每个调用方是否
           * 记得包 —— 新增一条（审批续跑 / 未来的分支）就会漏，而漏掉的后果是客户端把
           * 新输出当成网关重放丢掉（现场：回答完提问，新输出不出现 / 旧内容被再提交
           * 一遍）。
           *
           * 收口到 `runModelRound` 之后，这里只需原样透传；**不要**再包一层。
           */
          writeChunk,
        });
        syntheticContinuationPrompt = undefined;
        previousRoundUsedTools = result.stopReason === 'tool_use';

        if (result.usage) {
          // 采样每轮用量增量（EWMA）：自适应触发点的唯一输入来源。
          recordRoundUsageFromUsage(input.sessionId, result.usage);
          writeChunk(
            buildStreamUsageChunk({
              eventSequence,
              round,
              runId,
              usage: result.usage,
              context: {
                userId: input.userId,
                route,
                autoCompact: compactionSettings.auto,
                ...(compactionSettings.buffer !== undefined
                  ? { compactionBuffer: compactionSettings.buffer }
                  : {}),
              },
            }),
          );
          persistMonthlyUsageRecord({
            occurredAt: result.usageOccurredAt,
            inputPricePerMillion: route.inputPricePerMillion,
            outputPricePerMillion: route.outputPricePerMillion,
            cacheReadPricePerMillion: route.cacheReadPricePerMillion,
            cacheWritePricePerMillion: route.cacheWritePricePerMillion,
            usage: result.usage,
            userId: input.userId,
          });
          publishTeamUsageEvent({
            userId: input.userId,
            sessionId: input.sessionId,
            sessionContext,
            round,
            agentId: route.effectiveAgentId ?? undefined,
            provider: route.providerType ?? undefined,
            model: route.model ?? undefined,
            clientRequestId: input.payload.clientRequestId,
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            reasoningTokens: result.usage.reasoningTokens,
            cacheReadTokens: result.usage.cacheReadTokens,
            cacheWriteTokens: result.usage.cacheWriteTokens,
            costUsd:
              route.inputPricePerMillion !== undefined ||
              route.outputPricePerMillion !== undefined ||
              route.cacheReadPricePerMillion !== undefined ||
              route.cacheWritePricePerMillion !== undefined
                ? calculateTokenUsageCost({
                    inputTokens: result.usage.inputTokens,
                    outputTokens: result.usage.outputTokens,
                    cacheReadTokens: result.usage.cacheReadTokens,
                    cacheWriteTokens: result.usage.cacheWriteTokens,
                    inputPricePerMillion: route.inputPricePerMillion,
                    outputPricePerMillion: route.outputPricePerMillion,
                    cacheReadPricePerMillion: route.cacheReadPricePerMillion,
                    cacheWritePricePerMillion: route.cacheWritePricePerMillion,
                  })
                : undefined,
          });
        }

        let overflowTriggered = false;
        if (result.overflow === true) {
          const overflowResult = await triggerOverflowCompaction({
            userId: input.userId,
            sessionId: input.sessionId,
            metadataJson: sessionContext.metadataJson,
            clientRequestId: input.payload.clientRequestId,
            runId,
            route,
            compactionSettings,
            signal: abortController.signal,
            round,
            requestKind: 'conversation',
            roundResult: {
              overflow: result.overflow,
              stopReason: result.stopReason,
              usage: result.usage,
              upstreamError: result.upstreamError,
            },
          });
          sessionContext.metadataJson = overflowResult.metadataJson;
          if (overflowResult.recovered || overflowResult.syntheticContinuationPrompt) {
            overflowTriggered = true;
            if (overflowResult.syntheticContinuationPrompt) {
              syntheticContinuationPrompt = overflowResult.syntheticContinuationPrompt;
            }
          }
        }

        const shouldContinueAfterOverflowRecovery =
          result.overflow === true && overflowTriggered && round < MAX_CONTINUATION_ROUNDS;

        if (shouldContinueAfterOverflowRecovery && !result.shouldContinue) {
          continue;
        }

        if (result.stopReason === 'error' || result.shouldStop) {
          result.publishTerminal?.();
          wl.flush(ctx, result.statusCode);
          if (!shouldKeepPausedState) {
            setPersistedSessionStateStatus({
              sessionId: input.sessionId,
              status: 'idle',
              userId: input.userId,
            });
          }
          try {
            autoExtractMemoriesForRequest({
              userId: input.userId,
              sessionId: input.sessionId,
              clientRequestId: input.payload.clientRequestId,
              metadataJson: sessionContext.metadataJson,
            });
          } catch (error: unknown) {
            logGatewayWarn('memory auto extraction failed after resume completion', error);
          }
          // Session memory extraction (Layer 1 compaction support).
          // Fire-and-forget: extracts key session info for use by
          // Session Memory Compact during future compaction rounds.
          // 默认关闭（对齐参考库 v2.0.15：不存在该机制）；需要时用
          // OPENAWORK_ENABLE_SESSION_MEMORY_EXTRACTION=1 显式开启。
          try {
            const { extractSessionMemory, isSessionMemoryExtractionEnabled } =
              await import('../compaction/session-memory-extractor.js');
            if (isSessionMemoryExtractionEnabled()) {
              void extractSessionMemory({
                sessionId: input.sessionId,
                userId: input.userId,
                route,
              });
            }
          } catch {
            // Intentionally silent — session memory extraction is best-effort
          }
          return { pendingInteraction: shouldKeepPausedState, statusCode: result.statusCode };
        }

        const toolCallsResult = await executeToolCalls({
          clientRequestId: input.payload.clientRequestId,
          executionContext: createStreamExecutionContext(
            input.payload.clientRequestId,
            round + 1,
            requestData,
            input.userId,
          ),
          enabledToolNames,
          eventSequence,
          runId,
          signal: abortController.signal,
          sessionContext,
          sessionId: input.sessionId,
          state: result.state,
          taskRuntimeGuardContext,
          turnFileDiffs,
          userId: input.userId,
          writeChunk,
        });

        if (toolCallsResult.hasPendingPermission) {
          console.log(
            '[PERMISSION_PAUSE][RUNTIME] emitting done with tool_permission, sessionId=',
            input.sessionId,
            'runId=',
            runId,
          );
          writeChunk({
            type: 'done',
            stopReason: 'tool_permission',
            // 权限暂停也必须携带 upstreamSummary，否则前端会沿用上一轮的终态标签（如「已停止」）。
            upstreamSummary: buildRouteOnlyUpstreamSummary(route, 'tool_permission'),
            ...createRunEventMeta(runId, eventSequence),
          });
          setPersistedSessionStateStatus({
            sessionId: input.sessionId,
            status: 'paused',
            userId: input.userId,
          });
          wl.flush(ctx, 200);
          return { pendingInteraction: true, statusCode: 200 };
        }

        if (toolCallsResult.terminalInstructionExecuted) {
          // 终结指令执行成功 = 本轮用户可见结果已落库：直接收尾，不再发起下一轮
          // 模型请求（与 `stream.ts` 正常轮同一实现；漏了这条，审批续跑仍可能陷入
          // 「reply_direct → 再唤醒」的无限循环）。
          finishTerminalInstructionTurn({
            clientRequestId: input.payload.clientRequestId,
            eventSequence,
            flush: () => wl.flush(ctx, 200),
            logContext: 'resume',
            markCompletedOutcome: false,
            metadataJson: sessionContext.metadataJson,
            route,
            runId,
            sessionId: input.sessionId,
            setSessionIdle: !shouldKeepPausedState,
            userId: input.userId,
            writeDone: writeChunk,
          });
          return { pendingInteraction: shouldKeepPausedState, statusCode: 200 };
        }
      }
    } finally {
      clearInterval(runtimeThreadHeartbeat);
      clearSessionRuntimeThread({
        clientRequestId: input.payload.clientRequestId,
        sessionId: input.sessionId,
        userId: input.userId,
      });
      unsubscribeSessionEvents?.();
    }
  })().catch((err) => {
    if (abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      writeChunk({
        type: 'done',
        stopReason: 'cancelled',
        ...createRunEventMeta(runId, eventSequence),
      });
      wl.flush(ctx, 200);
      setPersistedSessionStateStatus({
        sessionId: input.sessionId,
        status: 'idle',
        userId: input.userId,
      });
      return { pendingInteraction: false, statusCode: 200 };
    }

    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'idle',
      userId: input.userId,
    });
    throw err;
  });

  registerInFlightStreamRequest({
    abortController,
    clientRequestId: input.payload.clientRequestId,
    execution,
    sessionId: input.sessionId,
    userId: input.userId,
  });
  // 线程级句柄（stop-active 的第二级判据）：与运行线程同生命周期登记。
  registerRuntimeExecutionHandle({
    abortController,
    clientRequestId: input.payload.clientRequestId,
    execution,
    sessionId: input.sessionId,
    userId: input.userId,
  });

  try {
    const result = await execution;
    if (!result.pendingInteraction) {
      clearInternalTeamResumeRequest(input.payload.clientRequestId);
    }
    return result;
  } catch (error) {
    clearInternalTeamResumeRequest(input.payload.clientRequestId);
    throw error;
  } finally {
    clearInFlightStreamRequest({
      clientRequestId: input.payload.clientRequestId,
      execution,
      sessionId: input.sessionId,
    });
    clearRuntimeExecutionHandle({
      clientRequestId: input.payload.clientRequestId,
      sessionId: input.sessionId,
      userId: input.userId,
    });
    void import('../handoff/workflow/inbound-delivery-dispatcher.js')
      .then(({ dispatchInboundDeliveries }) =>
        dispatchInboundDeliveries({ sessionId: input.sessionId }),
      )
      .catch((error) => logGatewayWarn(`[team-inbound] idle wake failed: ${String(error)}`));
  }
}

/**
 * 审批 resume 早期失败后的会话状态收敛（"批准后卡住"修复）。
 *
 * 抛点落在 `continueFromApprovedToolResult` 的 execution 兜底（其 `.catch` 负责把
 * 状态置回 idle）之前时——被批准工具执行崩溃、payload / 模型路由 / 工作区上下文
 * 解析失败——没有任何其它路径会把会话收回 idle：权限路由的 `.catch` 只记日志。
 * 会话将永远停在 running 却没有活跃流，客户端 attach 重试全部落空、恢复轮询无限
 * 循环、发送键长期禁用。
 *
 * 收敛口径与 `reconcileSessionStateStatus` 一致：仍有未处理交互（held-back 兄弟
 * 请求 / 待回答问题）时保持 paused 让浮窗继续可操作，否则回 idle。「他人在途」
 * 保护：同会话另一请求正在跑时不能把它的 running 置成 idle。
 */
function convergeSessionStateAfterFailedResume(input: {
  payload: ApprovedPermissionResumePayload;
  sessionId: string;
  userId: string;
}): void {
  const hasOtherInFlightRequest =
    getAnyInFlightStreamRequestForSession({
      excludeClientRequestId: input.payload.clientRequestId,
      sessionId: input.sessionId,
      userId: input.userId,
    }) !== undefined;
  if (hasOtherInFlightRequest) {
    return;
  }

  setPersistedSessionStateStatus({
    sessionId: input.sessionId,
    status: hasPendingSessionInteraction(input.sessionId) ? 'paused' : 'idle',
    userId: input.userId,
  });
}

/**
 * 同会话续跑串行队列。
 *
 * 同一轮里的多条待审批请求共享同一个 `clientRequestId`；`waitForSessionStreamSlot`
 * 按 `clientRequestId` 排除自身，因此并发的两次审批回复不会互相等待——两条续跑会
 * 同时进入 `replayBlockedToolCalls`，各自重放同一批 blocked calls（或先到的把
 * once 审批消费掉、后到的又弹一次审批）。按会话串行化续跑：前一条完成（通常因仍有
 * pending 而快速暂停）后下一条才开始，最终只重放一次、只续跑一轮。
 */
const sessionResumeQueues = new Map<string, Promise<void>>();

function enqueueSessionResume(sessionId: string, run: () => Promise<void>): Promise<void> {
  const previous = sessionResumeQueues.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  sessionResumeQueues.set(sessionId, tail);
  void tail.then(() => {
    if (sessionResumeQueues.get(sessionId) === tail) {
      sessionResumeQueues.delete(sessionId);
    }
  });
  return next;
}

export async function resumeApprovedPermissionRequest(input: {
  payload: ApprovedPermissionResumePayload;
  sessionId: string;
  userId: string;
}): Promise<void> {
  await enqueueSessionResume(input.sessionId, () => resumeApprovedPermissionRequestNow(input));
}

async function resumeApprovedPermissionRequestNow(input: {
  payload: ApprovedPermissionResumePayload;
  sessionId: string;
  userId: string;
}): Promise<void> {
  if (isTerminatedChildSession(input.sessionId)) {
    // 子会话已被停止/超时终止：拒绝复活，避免已取消的子代理重新执行工具。
    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'idle',
      userId: input.userId,
    });
    return;
  }

  // 阻塞调用解析刻意留在 try 内：线程注册与心跳都发生在它之前，finally 的清理
  // 路径因此对「解析抛错（payload 畸形）」同样生效；且解析失败也必须走 catch 的
  // 会话状态收敛，否则会话会停在 running 却没有活跃流（客户端 attach 重试全部
  // 落空、恢复轮询无限循环、发送键长期禁用）。解析本身是纯函数、不产生副作用，
  // 「先解析后注册」的旧顺序并无残留语义依赖。
  let blockedCalls: BlockedToolCallResumeEntry[] = [];

  // 运行线程必须在执行被批准的工具之前注册：工具执行期间（可能持续数秒）续跑
  // 已经在发布 terminal_* / tool_result 事件，但 `/stream/active`（以及 `/status`
  // 的 activeStream 投影）只有看到运行线程才会报告活跃流。若不在这里注册，客户端
  // 在批准后约 100ms 发起的 attach 会拿到「无活跃流」并放弃重试，续跑输出在界面上
  // 永远接不上（表现为「批准后卡住」）。`continueFromApprovedToolResult` 内部仍会
  // upsert / 清理同一线程（语义一致）；本层心跳覆盖「工具执行完成 → 模型轮注册
  // 线程」之间的空档。
  const resumeRuntimeThreadStartedAt = Date.now();
  upsertSessionRuntimeThread({
    clientRequestId: input.payload.clientRequestId,
    heartbeatAtMs: resumeRuntimeThreadStartedAt,
    sessionId: input.sessionId,
    startedAtMs: resumeRuntimeThreadStartedAt,
    userId: input.userId,
  });
  const resumeRuntimeThreadHeartbeat = setInterval(() => {
    // Best-effort liveness ping：瞬时 SQLite 错误不得逃逸成未捕获异常。
    try {
      touchSessionRuntimeThread({
        clientRequestId: input.payload.clientRequestId,
        sessionId: input.sessionId,
        userId: input.userId,
      });
    } catch (err) {
      logGatewayWarn(
        '[stream-runtime] resume runtime-thread heartbeat failed',
        err instanceof Error ? err.message : String(err),
      );
    }
  }, SESSION_RUNTIME_THREAD_HEARTBEAT_MS);

  let resumeResult: {
    pendingInteraction: boolean;
    statusCode: number;
    skippedContinuation?: boolean;
  };
  try {
    blockedCalls = resolveBlockedCalls(input.payload);

    resumeResult = await continueFromApprovedToolResult({
      initialToolResults: [],
      replayCalls: blockedCalls,
      payload: input.payload,
      resumedAfterApproval: true,
      sessionId: input.sessionId,
      userId: input.userId,
    });
    if (!resumeResult.skippedContinuation) {
      await reconcileResumedTaskChildSession({
        childSessionId: input.sessionId,
        clientRequestId: input.payload.clientRequestId,
        pendingInteraction: resumeResult.pendingInteraction,
        statusCode: resumeResult.statusCode,
        userId: input.userId,
      });
    }
  } catch (error) {
    clearInternalTeamResumeRequest(input.payload.clientRequestId);
    await reconcileResumedTaskChildSession({
      childSessionId: input.sessionId,
      clientRequestId: input.payload.clientRequestId,
      pendingInteraction: false,
      statusCode: 500,
      userId: input.userId,
    });
    convergeSessionStateAfterFailedResume(input);
    throw error;
  } finally {
    clearInterval(resumeRuntimeThreadHeartbeat);
    clearSessionRuntimeThread({
      clientRequestId: input.payload.clientRequestId,
      sessionId: input.sessionId,
      userId: input.userId,
    });
  }
}

/**
 * Resume session after a rejected permission request by feeding the rejection
 * as a tool error result, allowing the LLM to try a different approach.
 * Mirrors opencode's `continue_loop_on_deny` behavior.
 */
export async function resumeRejectedPermissionRequest(input: {
  payload: ApprovedPermissionResumePayload;
  feedback?: string;
  sessionId: string;
  userId: string;
}): Promise<void> {
  await enqueueSessionResume(input.sessionId, () => resumeRejectedPermissionRequestNow(input));
}

async function resumeRejectedPermissionRequestNow(input: {
  payload: ApprovedPermissionResumePayload;
  feedback?: string;
  sessionId: string;
  userId: string;
}): Promise<void> {
  if (isTerminatedChildSession(input.sessionId)) {
    // 子会话已被停止/超时终止：拒绝复活，避免已取消的子代理重新执行工具。
    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'idle',
      userId: input.userId,
    });
    return;
  }

  try {
    // 嵌套子调用（`<父调用 id>:<index>`）的拒绝必须回落到顶层 batch / run_code，
    // 否则 rejectToolPermission 找不到 tool part，转录里会多出一条不存在的 callID。
    const blockedCalls = resolveBlockedCallsToTopLevel({
      calls: resolveBlockedCalls(input.payload),
      sessionId: input.sessionId,
      userId: input.userId,
    });
    const rejectionError = input.feedback
      ? `权限已拒绝。用户反馈: ${input.feedback}`
      : '权限已拒绝，工具未执行。';
    const rejectionOutput = input.feedback
      ? `权限已拒绝。用户反馈: ${input.feedback}。请尝试其他方法。`
      : '权限已拒绝，工具未执行。请尝试其他方法。';

    // V2: Transition every blocked ToolPart to error state for the rejection
    for (const call of blockedCalls) {
      rejectToolPermission({
        sessionId: input.sessionId,
        userId: input.userId,
        callID: call.toolCallId,
        error: rejectionError,
      });
    }

    // Continue the stream loop with the rejection as a tool error
    const resumeResult = await continueFromApprovedToolResult({
      initialToolResults: blockedCalls.map((call) => ({
        isError: true,
        output: rejectionOutput,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      })),
      payload: input.payload,
      resumedAfterApproval: false,
      sessionId: input.sessionId,
      userId: input.userId,
    });
    if (!resumeResult.skippedContinuation) {
      await reconcileResumedTaskChildSession({
        childSessionId: input.sessionId,
        clientRequestId: input.payload.clientRequestId,
        pendingInteraction: resumeResult.pendingInteraction,
        statusCode: resumeResult.statusCode,
        userId: input.userId,
      });
    }
  } catch (error) {
    clearInternalTeamResumeRequest(input.payload.clientRequestId);
    await reconcileResumedTaskChildSession({
      childSessionId: input.sessionId,
      clientRequestId: input.payload.clientRequestId,
      pendingInteraction: false,
      statusCode: 500,
      userId: input.userId,
    });
    // 与 approve 路径对称：continue-on-deny 开启时路由置的是 running，早期失败
    // （解析 / 上下文 / 模型路由）同样没有任何兜底会把状态收回 idle。
    convergeSessionStateAfterFailedResume(input);
    throw error;
  }
}

export async function runSessionInBackground(input: {
  onStarted?: () => void;
  requestData: Record<string, unknown>;
  sessionId: string;
  signal?: AbortSignal;
  teamResumeRootSessionId?: string;
  userId: string;
  writeChunk?: (chunk: RunEvent) => void;
}): Promise<HandleStreamResult> {
  const sessionContext = loadSessionContext(input.sessionId, input.userId);
  if (!sessionContext) {
    throw new Error(`目标会话不存在：${input.sessionId}`);
  }

  const user = loadSessionUser(input.sessionId, input.userId);
  if (!user) {
    throw new Error(`Session user not found: ${input.userId}`);
  }

  const requestData = streamRequestSchema.parse(input.requestData);
  if (input.teamResumeRootSessionId) {
    rememberInternalTeamResumeRequest({
      clientRequestId: requestData.clientRequestId,
      rootSessionId: input.teamResumeRootSessionId,
      sessionId: input.sessionId,
      userId: input.userId,
    });
  }

  try {
    const result = await handleStreamRequest({
      headers: {},
      ip: 'internal',
      method: 'INTERNAL',
      path: `/sessions/${input.sessionId}/stream/background`,
      requestData,
      signal: input.signal,
      sessionContext,
      sessionId: input.sessionId,
      teamResumeRootSessionId: input.teamResumeRootSessionId,
      transport: 'SSE',
      user,
      writeChunk: input.writeChunk ?? (() => undefined),
      onStarted: input.onStarted,
    });
    if (result.stopReason !== 'tool_permission') {
      clearInternalTeamResumeRequest(requestData.clientRequestId);
    }
    // replay 命中会返回其真实 stopReason（包括权限暂停），不可仅凭 HTTP 200 判成功。
    // 其余缺少 stopReason 的 early-return（如模型绑定不可用、会话冲突）仍视为 error。
    if (!result.stopReason) {
      return {
        ...result,
        stopReason: 'error' as const,
        errorSummary:
          result.errorSummary ??
          `stream 执行未正常结束（statusCode=${result.statusCode}，无 stopReason），可能模型路由解析失败或 session 冲突`,
      };
    }
    return result;
  } catch (error) {
    clearInternalTeamResumeRequest(requestData.clientRequestId);
    throw error;
  }
}

/**
 * 从既有历史继续执行一轮（唤醒父会话），**不新增用户轮**。
 *
 * 与 `runSessionInBackground` 的关键区别：后者会持久化一条用户消息（「用户发言」语义），
 * 本函数只触发执行——输入（例如已落库的子代理完成通知）必须已存在于会话历史中。
 * 对齐上游 opencode 的 `sessions.synthetic`（入库）与 `execution.wake`（执行）两段分离。
 *
 * 幂等：调用方应传入稳定的 `clientRequestId`（如通知身份 `notificationId`），
 * 复用既有「按请求的已完成重放」语义，重复唤醒不会重复执行。
 */
export async function continueSessionFromHistory(input: {
  clientRequestId: string;
  onStarted?: () => void;
  sessionId: string;
  signal?: AbortSignal;
  userId: string;
  writeChunk?: (chunk: RunEvent) => void;
}): Promise<HandleStreamResult> {
  const sessionContext = loadSessionContext(input.sessionId, input.userId);
  if (!sessionContext) {
    throw new Error(`目标会话不存在：${input.sessionId}`);
  }

  if (hasPendingSessionInteraction(input.sessionId)) {
    setPersistedSessionStateStatus({ ...input, status: 'paused' });
    input.writeChunk?.({ type: 'done', stopReason: 'tool_permission' });
    return { statusCode: 200, stopReason: 'tool_permission' };
  }

  const user = loadSessionUser(input.sessionId, input.userId);
  if (!user) {
    throw new Error(`Session user not found: ${input.userId}`);
  }

  // `message` 在此模式下不承载输入（输入已在历史中），但 schema 要求该字段存在。
  const requestData = streamRequestSchema.parse({
    clientRequestId: input.clientRequestId,
    message: '',
  });

  return handleStreamRequest({
    continueFromHistory: true,
    headers: {},
    ip: 'internal',
    method: 'INTERNAL',
    path: `/sessions/${input.sessionId}/stream/continue`,
    requestData,
    ...(input.signal ? { signal: input.signal } : {}),
    sessionContext,
    sessionId: input.sessionId,
    transport: 'SSE',
    user,
    writeChunk: input.writeChunk ?? (() => undefined),
    onStarted: input.onStarted,
  });
}

export async function resumeAnsweredQuestionRequest(input: {
  payload: ApprovedPermissionResumePayload;
  answerOutput: string;
  dialogueModeAfterApproval?: DialogueMode;
  skipModelRound?: boolean;
  sessionId: string;
  userId: string;
}): Promise<void> {
  await enqueueSessionResume(input.sessionId, () => resumeAnsweredQuestionRequestNow(input));
}

async function resumeAnsweredQuestionRequestNow(input: {
  payload: ApprovedPermissionResumePayload;
  answerOutput: string;
  dialogueModeAfterApproval?: DialogueMode;
  skipModelRound?: boolean;
  sessionId: string;
  userId: string;
}): Promise<void> {
  if (isTerminatedChildSession(input.sessionId)) {
    // 子会话已被停止/超时终止：拒绝复活，避免已取消的子代理重新执行工具。
    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'idle',
      userId: input.userId,
    });
    return;
  }

  // 纵深防御：陈旧答复（该轮已不是会话的最新用户轮）不驱动模型。
  //
  // 注意这里**不能**直接 return —— 「迟到回答」的既定语义是「写入答案留痕、但不重放
  // 已翻篇的兄弟调用、也不跑模型」（见下方 `hasTurnContinuationAfterPause` 分支与
  // `question-resume-pending-gate.test.ts` 的迟到回答用例）。直接跳过会让用户两小时后
  // 提交的答案在历史里彻底消失。真正要防的是「驱动模型」，那一步已由该分支拦下。
  //
  // 落库走 `appendSessionMessageV2({ replaceExisting: true })` 时，行会被搬到会话末尾
  // （先按 `(session_id, client_request_id, role)` 删除、再以当前最大 seq 插入）。这
  // **不会污染模型视图**：`message-to-model-messages.ts` 的 tool 结果按 `toolCallId`
  // 归并到所属 assistant 消息并去重，旧轮的 pending part 先占位成「被中断」，迟到的
  // 那条不会再被 emit。因此不需要额外守卫，只需保证不跑模型。

  let resumeResult: {
    pendingInteraction: boolean;
    statusCode: number;
    skippedContinuation?: boolean;
  };
  try {
    // 回答替代提问锚点的执行结果；迟到回答只入库，不重放已经翻篇的兄弟调用。
    resumeResult = await continueFromApprovedToolResult({
      ...(input.skipModelRound === true ? { skipModelRound: true } : {}),
      ...(input.dialogueModeAfterApproval
        ? { dialogueModeAfterApproval: input.dialogueModeAfterApproval }
        : {}),
      replayCalls: resolveBlockedCalls(input.payload).filter(
        (call) => call.toolCallId !== input.payload.toolCallId,
      ),
      initialToolResults: [
        {
          isError: false,
          output: input.answerOutput,
          toolCallId: input.payload.toolCallId,
          toolName: input.payload.toolName,
        },
      ],
      payload: input.payload,
      sessionId: input.sessionId,
      userId: input.userId,
    });
  } catch (error) {
    await reconcileResumedTaskChildSession({
      childSessionId: input.sessionId,
      clientRequestId: input.payload.clientRequestId,
      pendingInteraction: false,
      statusCode: 500,
      userId: input.userId,
    });
    throw error;
  }
  if (!resumeResult.skippedContinuation) {
    await reconcileResumedTaskChildSession({
      childSessionId: input.sessionId,
      clientRequestId: input.payload.clientRequestId,
      pendingInteraction: resumeResult.pendingInteraction,
      statusCode: resumeResult.statusCode,
      userId: input.userId,
    });
  }
}
