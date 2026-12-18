/**
 * delegation 域 handler(261009-tool-sandbox 拆分 P4 / T-15)。
 *
 * 由 `tool-sandbox.ts::executeGatewayManagedToolImpl` 原位搬出,零行为变更:
 * `isTaskToolName(request.toolName)` 谓词块(含 task 生命周期派发 / resume /
 * 后台注册 / 失败回滚)逐字保留。
 * 谓词调用点仍原位保留在门面 if 链(`if (isTaskToolName(request.toolName)) return
 * handleTaskTool(handlerContext);`),handler 内以 ctx 重算同一判定(flat MCP 同款手法)。
 * 派发顺序仍由门面的 if 链决定(本模块不参与顺序决策)。
 *
 * 261102 批次 B（T-20）：`call_omo_agent` 分支体已删除；该入口收敛为规范名
 * `subagent`，其白名单校验按 D2-a 迁至 Claude Code `Agent` 输入适配层
 * （claude-code/claude-code-input-adapters.ts），本模块不再持有任何 call_omo_agent 逻辑。
 *
 * 261130（任务图并发）：派发路径此前是「load 整张图 → 大量 await → addTask → save」，
 * 两次并发派发（`batch` 的 `Promise.all`）会双双读到同一份旧图，后 save 者把先派发的那条
 * task 整条覆盖掉，先派发的子代理随即在 `runChildTaskSessionInBackground` 里查不到自己而
 * 静默放弃。现在「load 图 → 推导 → 子会话行 → 图变更 → save → 发布事件」整段收进
 * `withTaskGraphMutex`（见 `task/task-graph-mutex.ts`），**起轮与结果刷新留在锁外**——
 * 锁只覆盖毫秒级的图读写，前台子代理（会跑完整个子代理）绝不持锁。
 */

import {
  AgentTaskManagerImpl,
  resolveSessionPermissionMode,
  type ToolCallResult,
} from '@openAwork/agent-core';
import { randomUUID } from 'node:crypto';
import { sqliteGet, sqliteRun } from '../../../infra/db.js';
import { logGatewayWarn } from '../../../infra/gateway-logger.js';
import { appendSessionMessageV2 as appendSessionMessage } from '../../../message/message-v2-adapter.js';
import {
  normalizeUpstreamRetryMaxRetries,
  UPSTREAM_RETRY_MAX_RETRIES_KEY,
} from '../../../provider/upstream-retry-policy.js';
import { publishSessionRunEvent } from '../../../session/session-run-events.js';
import {
  resolveInheritedDialogueMode,
  resolveInheritedRunCodeDisabled,
} from '../../../session/session-runtime-policy.js';
import {
  hasTeamDefinition,
  parseSessionMetadataJson,
} from '../../../session/session-workspace-metadata.js';
import { getEffectiveSkillsForSession } from '../../../skill/skill-selection-context.js';
import {
  buildTaskToolBackgroundMessage,
  buildTaskToolTerminalMessage,
} from '../../../task/delegated-task-display.js';
import { checkSubagentDepthAllowed } from '../../../task/subagent-depth.js';
import { getTaskSessionLimitError } from '../../../task/subagent-limits.js';
import {
  completeInheritedParentModel,
  resolveInheritedParentModel,
  resolveSubagentModelPolicyForUser,
} from '../../../task/subagent-model-policy.js';
import { resolveDelegatedAgent } from '../../../task/task-agent-resolution.js';
import { selectDelegatedModelForUser } from '../../../task/task-model-selection.js';
import { upsertTaskParentContext } from '../../../task/task-parent-context-store.js';
import { isTaskToolName, taskToolDefinition } from '../../../task/task-tools.js';
import { withTaskGraphMutex } from '../../../task/task-graph-mutex.js';
import {
  buildTaskToolOutput,
  loadTaskGraphForSession,
  mapTaskStatusToToolOutputStatus,
  readChildSessionTerminalReason,
  readChildSessionTimeoutSource,
  CHILD_SESSION_TERMINAL_REASON_KEY,
  CHILD_SESSION_TIMEOUT_SOURCE_KEY,
  TASK_CHILD_REQUEST_ID_KEY,
  TASK_PARENT_TOOL_CALL_ID_KEY,
  TASK_PARENT_TOOL_REQUEST_ID_KEY,
} from '../child-session.js';
import type { SandboxHandlerContext } from '../context.js';
import { getSessionMetadata, getSessionOwnerUserId } from '../session-context.js';
import {
  finalizeChildTaskRunSafely,
  registerBackgroundChildTask,
  releaseChildSessionActiveSlot,
  runChildTaskSessionInBackground,
} from '../task-background.js';
import {
  buildDelegatedChildRequestData,
  buildTaskTags,
  findTaskBySessionId,
  findTeamRoleBindingForAgent,
  resolveTaskGraphTurnClientRequestId,
} from '../task-reference.js';
import { formatToolInputValidationOutput } from '../whitelist.js';

/**
 * 锁内派发的产物。
 *
 * 三种终局互斥：
 * - `error`：参数以外的拒绝（限额 / 深度 / 子会话缺失），直接回给模型；
 * - `settled`：目标 task 已在运行，回一条状态说明（不是错误）；
 * - `dispatched`：图与子会话行都已落定，剩下的起轮交给锁外。
 */
type DelegationPlan =
  | { kind: 'error'; output: string }
  | { kind: 'settled'; output: ReturnType<typeof buildTaskToolOutput> }
  | {
      kind: 'dispatched';
      childSessionId: string;
      childTaskId: string;
      canExecuteImmediately: boolean;
      shouldRunInBackground: boolean;
      childRequestData: ReturnType<typeof buildDelegatedChildRequestData>;
      status: string;
    };

/**
 * 派发期已置位的状态，供锁外回滚使用。
 *
 * 子会话行与任务图落定之后还有若干可抛错的操作（消息落库 / 图 save / 事件发布），
 * 一旦抛错逃出锁内段，子会话会残留成「有 task 记录、没有执行体」的孤儿，还会持续
 * 占用任务树的活跃子代理名额。回滚必须在**锁外**做：
 * `finalizeChildTaskRun` 自己会再取一次图，锁内重入会死锁（互斥不可重入）。
 */
interface DispatchRollbackState {
  childSessionId: string | null;
  childTaskId: string | null;
  childClientRequestId?: string;
}

export async function handleTaskTool(ctx: SandboxHandlerContext): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput, executionContext } = ctx;
  if (!isTaskToolName(request.toolName)) return null;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }

  const parsed = taskToolDefinition.inputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }

  // `description` is now optional in the schema — models commonly
  // omit it since `prompt` already carries the full intent. We
  // derive a short fallback from the prompt's first 40 chars so
  // downstream consumers (task graph, session title, display
  // messages) always have a non-empty label.
  const effectiveTaskDescription = parsed.data.description ?? parsed.data.prompt.slice(0, 40);

  // 以下全部是锁外准备工作：只读会话元数据 / 解析 Agent 与模型，不碰任务图。
  // 放在锁内的只有「读图 → 改图 → 写图」——这些准备工作含 async I/O（模型选择可能查库），
  // 放进锁里会把并行派发排队成一串行。
  const parentEffective = getEffectiveSkillsForSession(sessionId) ?? undefined;
  const resolvedAgent = resolveDelegatedAgent(userId, parsed.data, {
    parentEffective,
  });
  if (resolvedAgent.droppedSkills.length > 0) {
    // Audit only — do not block delegation. Spec calls for a single-line
    // visibility log so observability can spot mis-configured filters.
    console.warn(
      `[task-delegate] dropped skills outside effective set: parentSession=${sessionId} dropped=${resolvedAgent.droppedSkills.join(',')}`,
    );
  }
  const selectedDelegatedModel = await selectDelegatedModelForUser(
    userId,
    resolvedAgent.modelEntries,
  );
  const parentSessionRow = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  const parentSessionMetadata = parentSessionRow
    ? parseSessionMetadataJson(parentSessionRow.metadata_json)
    : {};
  const teamRoleBinding = findTeamRoleBindingForAgent(parentSessionMetadata, resolvedAgent.agentId);
  const delegatedModel = teamRoleBinding
    ? {
        modelId:
          teamRoleBinding.modelId ??
          selectedDelegatedModel?.modelId ??
          resolvedAgent.modelEntries[0]?.modelId ??
          teamRoleBinding.agentId,
        ...(teamRoleBinding.providerId
          ? { providerId: teamRoleBinding.providerId }
          : selectedDelegatedModel?.providerId
            ? { providerId: selectedDelegatedModel.providerId }
            : {}),
        ...(teamRoleBinding.variant
          ? { variant: teamRoleBinding.variant }
          : resolvedAgent.modelVariant
            ? { variant: resolvedAgent.modelVariant }
            : selectedDelegatedModel?.variant
              ? { variant: selectedDelegatedModel.variant }
              : {}),
      }
    : selectedDelegatedModel
      ? {
          ...selectedDelegatedModel,
          ...(resolvedAgent.modelVariant ? { variant: resolvedAgent.modelVariant } : {}),
        }
      : undefined;
  // inherit-main 或自动选择无可用候选时，继承主对话当前模型；
  // thinking 仍由 category 自动决定（buildDelegatedChildRequestData 不变）。
  // 团队模板是权威来源：team role binding 命中、或父会话带 teamDefinition 时不参与本策略，
  // 本设置只治理普通聊天派生的子代理。
  const subagentModelPolicy = resolveSubagentModelPolicyForUser(userId);
  const inheritedParentModelCandidate =
    !teamRoleBinding &&
    !hasTeamDefinition(parentSessionMetadata) &&
    (subagentModelPolicy.modelMode === 'inherit-main' || !delegatedModel)
      ? resolveInheritedParentModel({
          requestData: executionContext?.requestData,
          parentSessionMetadata,
        })
      : undefined;
  // 父轮请求可能只带 model：反查模型归属 provider，否则子会话流式解析会静默回落到聊天模型。
  const inheritedParentModelOwner =
    inheritedParentModelCandidate && !inheritedParentModelCandidate.providerId
      ? await selectDelegatedModelForUser(userId, [inheritedParentModelCandidate.modelId])
      : undefined;
  const inheritedParentModel = inheritedParentModelCandidate
    ? completeInheritedParentModel(inheritedParentModelCandidate, () => inheritedParentModelOwner)
    : undefined;
  const effectiveDelegatedModel = inheritedParentModel ?? delegatedModel;
  const requestedSkills = resolvedAgent.requestedSkills;
  const category = parsed.data.category?.trim();
  const taskTags = buildTaskTags({
    agentId: resolvedAgent.agentId,
    category,
    requestedSkills,
  });
  const requestedTaskId = parsed.data.task_id;
  const requestedSessionId = parsed.data.session_id;
  const parentToolReference =
    executionContext?.clientRequestId !== undefined
      ? {
          clientRequestId: executionContext.clientRequestId,
          toolCallId: request.toolCallId,
        }
      : undefined;
  const rollbackState: DispatchRollbackState = { childSessionId: null, childTaskId: null };

  let plan: DelegationPlan;
  try {
    plan = await withTaskGraphMutex(sessionId, () =>
      planDelegation({
        category,
        effectiveDelegatedModel,
        effectiveTaskDescription,
        executionContext,
        parentSessionMetadata,
        parentToolReference,
        parsedData: parsed.data,
        requestToolCallId: request.toolCallId,
        requestedSessionId,
        requestedSkills,
        requestedTaskId,
        resolvedAgent,
        rollbackState,
        sessionId,
        taskTags,
        userId,
      }),
    );
  } catch (error) {
    await rollbackDispatchFailure({
      error,
      parentSessionId: sessionId,
      parentToolReference,
      requestedSkills,
      resolvedAgent,
      rollbackState,
      taskCategory: category,
      taskTitle: effectiveTaskDescription,
      userId,
    });
    throw error;
  }

  if (plan.kind === 'error') {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: plan.output,
      isError: true,
      durationMs: 0,
    };
  }
  if (plan.kind === 'settled') {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: plan.output,
      isError: false,
      durationMs: 0,
    };
  }

  // 锁外起轮：以下每一步都可能持续数分钟（前台子代理 / 唤醒父会话），绝不持锁。
  const taskManager = new AgentTaskManagerImpl();
  if (plan.shouldRunInBackground && plan.childRequestData) {
    registerBackgroundChildTask({
      assignedAgent: resolvedAgent.agentId,
      childSessionId: plan.childSessionId,
      childClientRequestId: plan.childRequestData.clientRequestId,
      childTaskId: plan.childTaskId,
      parentSessionId: sessionId,
      parentToolReference,
      taskTitle: effectiveTaskDescription,
    });
    setTimeout(() => {
      void runChildTaskSessionInBackground({
        assignedAgent: resolvedAgent.agentId,
        childSessionId: plan.childSessionId,
        childTaskId: plan.childTaskId,
        parentToolReference,
        parentSessionId: sessionId,
        requestData: plan.childRequestData as Record<string, unknown>,
        requestedSkills,
        taskCategory: category,
        taskTitle: effectiveTaskDescription,
        userId,
      });
    }, 0);
  }

  if (!plan.shouldRunInBackground && plan.childRequestData) {
    await runChildTaskSessionInBackground({
      assignedAgent: resolvedAgent.agentId,
      childSessionId: plan.childSessionId,
      childTaskId: plan.childTaskId,
      parentToolReference,
      parentSessionId: sessionId,
      requestData: plan.childRequestData,
      requestedSkills,
      taskCategory: category,
      taskTitle: effectiveTaskDescription,
      userId,
    });
    const refreshedGraph = await loadTaskGraphForSession(taskManager, sessionId);
    const refreshedTask = refreshedGraph.tasks[plan.childTaskId];
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: buildTaskToolOutput({
        assignedAgent: refreshedTask?.assignedAgent ?? resolvedAgent.agentId,
        category,
        errorMessage: refreshedTask?.errorMessage,
        message: buildTaskToolTerminalMessage({
          agent: refreshedTask?.assignedAgent ?? resolvedAgent.agentId,
          category,
          completedAt: refreshedTask?.completedAt,
          errorMessage: refreshedTask?.errorMessage,
          resultText: refreshedTask?.result,
          sessionId: plan.childSessionId,
          startedAt: refreshedTask?.startedAt,
          status:
            refreshedTask?.status === 'failed'
              ? 'failed'
              : refreshedTask?.status === 'cancelled'
                ? 'cancelled'
                : 'done',
        }),
        requestedSkills,
        reason: readChildSessionTerminalReason(getSessionMetadata(plan.childSessionId)),
        result: refreshedTask?.result,
        sessionId: plan.childSessionId,
        status: mapTaskStatusToToolOutputStatus(refreshedTask?.status ?? plan.status),
        taskId: plan.childTaskId,
        timeoutSource: readChildSessionTimeoutSource(getSessionMetadata(plan.childSessionId)),
      }),
      isError: refreshedTask?.status === 'failed',
      durationMs: 0,
    };
  }

  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: buildTaskToolOutput({
      assignedAgent: resolvedAgent.agentId,
      category,
      message: buildTaskToolBackgroundMessage({
        agent: resolvedAgent.agentId,
        category,
        description: effectiveTaskDescription,
        sessionId: plan.childSessionId,
        status: plan.shouldRunInBackground || plan.canExecuteImmediately ? 'running' : 'pending',
        taskId: plan.childTaskId,
      }),
      requestedSkills,
      sessionId: plan.childSessionId,
      status: plan.shouldRunInBackground || plan.canExecuteImmediately ? 'running' : 'pending',
      taskId: plan.childTaskId,
    }),
    isError: false,
    durationMs: 0,
  };
}

/** 锁内派发入参。除 `rollbackState` 外全部只读。 */
interface PlanDelegationInput {
  category: string | undefined;
  effectiveDelegatedModel: { modelId: string; providerId?: string; variant?: string } | undefined;
  effectiveTaskDescription: string;
  executionContext: SandboxHandlerContext['executionContext'];
  parentSessionMetadata: Record<string, unknown>;
  parentToolReference: { clientRequestId: string; toolCallId: string } | undefined;
  parsedData: ReturnType<typeof taskToolDefinition.inputSchema.parse>;
  requestToolCallId: string;
  requestedSessionId: string | undefined;
  requestedSkills: string[];
  requestedTaskId: string | undefined;
  resolvedAgent: ReturnType<typeof resolveDelegatedAgent>;
  rollbackState: DispatchRollbackState;
  sessionId: string;
  taskTags: string[];
  userId: string;
}

/**
 * 锁内的派发核心：读图 → 判定 → 写子会话行 → 改图 → save → 发布事件。
 *
 * 之所以整段放进锁里：`AgentTaskStoreImpl.save()` 是**整份 JSON 覆写**，两次并发
 * 「load → 改 → save」会让后写者覆盖先写者。本函数内没有任何长耗时副作用
 * （起轮 / 唤醒父会话都在调用方锁外），因此持锁时间是毫秒级。
 */
async function planDelegation(input: PlanDelegationInput): Promise<DelegationPlan> {
  const {
    category,
    effectiveDelegatedModel,
    effectiveTaskDescription,
    executionContext,
    parentSessionMetadata,
    parentToolReference,
    parsedData,
    requestToolCallId,
    requestedSessionId,
    requestedSkills,
    requestedTaskId,
    resolvedAgent,
    rollbackState,
    sessionId,
    taskTags,
    userId,
  } = input;

  const taskManager = new AgentTaskManagerImpl();
  const graph = await loadTaskGraphForSession(taskManager, sessionId);
  const existingTask = requestedTaskId ? graph.tasks[requestedTaskId] : null;
  const existingTaskBySession =
    existingTask?.sessionId || !requestedSessionId
      ? null
      : findTaskBySessionId(graph, requestedSessionId);
  const resumableTask = existingTask?.sessionId
    ? existingTask
    : existingTaskBySession?.sessionId
      ? existingTaskBySession
      : null;
  const childSessionId = resumableTask?.sessionId ?? requestedSessionId ?? randomUUID();
  rollbackState.childSessionId = childSessionId;
  // 子代理嵌套深度限制（对齐上游 `experimental.subagent_depth`，默认 1）。
  // 仅约束「新建子会话」；恢复既有子会话（session_id / task_id 命中）不受限，
  // 否则已完成的任务将无法被继续。
  const isResumingExistingChild = Boolean(resumableTask?.sessionId ?? requestedSessionId);
  if (!isResumingExistingChild) {
    const depthCheck = checkSubagentDepthAllowed({
      parentSessionId: sessionId,
      userId,
    });
    if (!depthCheck.allowed) {
      return { kind: 'error', output: depthCheck.message };
    }
  }
  const childSessionTitle = `${effectiveTaskDescription} (@${resolvedAgent.agentId})`;
  const childRequestData = buildDelegatedChildRequestData({
    agentId: resolvedAgent.agentId,
    ...(category ? { category } : {}),
    childSessionId,
    executionContext,
    modelSelection: effectiveDelegatedModel,
    prompt: parsedData.prompt,
    systemPrompt: resolvedAgent.systemPrompt,
    toolCallId: requestToolCallId,
  });
  const childClientRequestId = childRequestData?.clientRequestId;
  const canExecuteImmediately = childRequestData !== null;
  const shouldRunInBackground = canExecuteImmediately && parsedData.run_in_background === true;

  const childSessionMetadata: Record<string, unknown> = {
    parentSessionId: sessionId,
    subagentType: resolvedAgent.agentId,
    createdByTool: 'task',
    delegatedPromptVersion: 'v2',
    delegatedSystemPrompt: resolvedAgent.systemPrompt,
    delegatedModelCandidates: resolvedAgent.modelCandidates,
    requestedSkills,
  };
  if (effectiveDelegatedModel?.modelId) {
    childSessionMetadata.modelId = effectiveDelegatedModel.modelId;
  }
  if (effectiveDelegatedModel?.providerId) {
    childSessionMetadata.providerId = effectiveDelegatedModel.providerId;
  }
  if (effectiveDelegatedModel?.variant) {
    childSessionMetadata.variant = effectiveDelegatedModel.variant;
  }
  if (parentToolReference) {
    childSessionMetadata[TASK_PARENT_TOOL_REQUEST_ID_KEY] = parentToolReference.clientRequestId;
    childSessionMetadata[TASK_PARENT_TOOL_CALL_ID_KEY] = parentToolReference.toolCallId;
  }
  if (category) {
    childSessionMetadata.taskCategory = category;
  }
  const inheritedWorkingDirectory = parentSessionMetadata.workingDirectory;
  if (typeof inheritedWorkingDirectory === 'string') {
    childSessionMetadata.workingDirectory = inheritedWorkingDirectory;
  }
  // 子会话不带 `source`，故来源托管父会话（渠道 / 定时任务）的脏 `dialogueMode` 一旦被
  // 继承，子会话就会落进澄清只读白名单（豁免按自身 `source` 判定）——工具面被收敛成只读。
  // 判定收敛到 `resolveInheritedDialogueMode`：来源托管父会话一律不继承。
  const inheritedDialogueMode = resolveInheritedDialogueMode(parentSessionMetadata);
  if (inheritedDialogueMode !== undefined) {
    childSessionMetadata.dialogueMode = inheritedDialogueMode;
  }
  // 继承会话级「PTC 模式」关闭态：`run_code` 与 `dialogueMode` 同为**工具面**控制，
  // 判定读的是会话自身 metadata（`session-tool-visibility.ts` 与
  // `stream-system-prompts.ts` 的 `isRunCodePromptEnabled` 都走这一口径）。不继承会让
  // 「父会话关掉 PTC」对整棵委派子树失效——子代理照旧有 `run_code`、照旧被注入 PTC
  // 指导段，用户在顶栏做的收敛只覆盖自己。
  //
  // 只继承「关闭」（该键存禁用、缺席 = 可用），父会话未关闭时保持键缺席，不留 `false` 脏键。
  const inheritedRunCodeDisabled = resolveInheritedRunCodeDisabled(parentSessionMetadata);
  if (inheritedRunCodeDisabled !== undefined) {
    childSessionMetadata.runCodeDisabled = inheritedRunCodeDisabled;
  }
  // 继承权限档位：子代理 session 在后台运行，无法与用户交互审批。
  // permissionMode 是规范键，仅在父会话确实表达过档位时才继承（已写规范键，
  // 或历史布尔 yoloMode === true）——auto-edit 父会话的子会话不得降级为 ask；
  // 父会话未表达时保持缺席（读取侧按 ask 兜底，不凭空写入）。
  // 旧布尔 yoloMode 同步保留，兼容仍直接读取它的历史消费方。
  if (
    parentSessionMetadata.permissionMode !== undefined ||
    parentSessionMetadata.yoloMode === true
  ) {
    childSessionMetadata.permissionMode = resolveSessionPermissionMode(parentSessionMetadata);
  }
  if (parentSessionMetadata.yoloMode === true) {
    childSessionMetadata.yoloMode = true;
  }
  const inheritedUpstreamRetryMaxRetries =
    normalizeUpstreamRetryMaxRetries(childRequestData?.[UPSTREAM_RETRY_MAX_RETRIES_KEY]) ??
    normalizeUpstreamRetryMaxRetries(parentSessionMetadata[UPSTREAM_RETRY_MAX_RETRIES_KEY]);
  if (inheritedUpstreamRetryMaxRetries !== undefined) {
    childSessionMetadata[UPSTREAM_RETRY_MAX_RETRIES_KEY] = inheritedUpstreamRetryMaxRetries;
  }
  const existingChildSession = sqliteGet<{
    id: string;
    metadata_json: string;
  }>('SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1', [
    childSessionId,
    userId,
  ]);
  if (resumableTask?.sessionId && !existingChildSession) {
    return {
      kind: 'error',
      output: `Existing child session ${childSessionId} was not found for task ${resumableTask.id}`,
    };
  }

  const taskSessionLimitError = getTaskSessionLimitError({
    currentSessionId: sessionId,
    excludeActiveSessionId: resumableTask?.sessionId,
    userId,
  });
  if (taskSessionLimitError) {
    return { kind: 'error', output: taskSessionLimitError };
  }

  const buildCurrentTaskOutput = (taskState: {
    assignedAgent?: string;
    errorMessage?: string;
    message?: string;
    result?: string;
    status: string;
    taskId: string;
  }) =>
    buildTaskToolOutput({
      assignedAgent: taskState.assignedAgent ?? resolvedAgent.agentId,
      category,
      errorMessage: taskState.errorMessage,
      message: taskState.message,
      requestedSkills,
      reason: readChildSessionTerminalReason(getSessionMetadata(childSessionId)),
      result: taskState.result,
      sessionId: childSessionId,
      status: mapTaskStatusToToolOutputStatus(taskState.status),
      taskId: taskState.taskId,
      timeoutSource: readChildSessionTimeoutSource(getSessionMetadata(childSessionId)),
    });

  if (resumableTask?.sessionId) {
    const existingChildSessionState = sqliteGet<{ state_status: string }>(
      'SELECT state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
      [childSessionId, userId],
    );
    const isAlreadyRunning =
      resumableTask.status === 'running' || existingChildSessionState?.state_status === 'running';

    if (isAlreadyRunning) {
      return {
        kind: 'settled',
        output: buildCurrentTaskOutput({
          assignedAgent: resumableTask.assignedAgent,
          errorMessage: resumableTask.errorMessage,
          message: buildTaskToolBackgroundMessage({
            agent: resumableTask.assignedAgent ?? resolvedAgent.agentId,
            category,
            description: effectiveTaskDescription,
            sessionId: childSessionId,
            status: mapTaskStatusToToolOutputStatus(resumableTask.status),
            taskId: resumableTask.id,
          }),
          result: resumableTask.result,
          status: resumableTask.status,
          taskId: resumableTask.id,
        }),
      };
    }
  }

  const metadata = {
    ...parseSessionMetadataJson(existingChildSession?.metadata_json ?? '{}'),
    ...childSessionMetadata,
  };
  // PTC 开关必须跟随**本次**父会话状态，而不是只做一次写入：resume 既有子会话时
  // 上面的展开是 `{ ...存量, ...本次 }`，父会话已重新开启 PTC（键缺席）时本次不写该键，
  // 存量里的 `true` 会原地留下——表现为「父会话恢复了 PTC，resume 的子代理仍然没有」。
  // 故父会话未关闭时显式删键（仍不写 `false`，保持「缺席 = 可用」语义）。
  if (inheritedRunCodeDisabled === undefined) {
    delete metadata['runCodeDisabled'];
  }
  delete metadata[CHILD_SESSION_TERMINAL_REASON_KEY];
  delete metadata[CHILD_SESSION_TIMEOUT_SOURCE_KEY];
  delete metadata[TASK_CHILD_REQUEST_ID_KEY];
  delete metadata[TASK_PARENT_TOOL_REQUEST_ID_KEY];
  delete metadata[TASK_PARENT_TOOL_CALL_ID_KEY];
  if (typeof childClientRequestId === 'string') {
    metadata[TASK_CHILD_REQUEST_ID_KEY] = childClientRequestId;
    rollbackState.childClientRequestId = childClientRequestId;
  }
  if (parentToolReference) {
    metadata[TASK_PARENT_TOOL_REQUEST_ID_KEY] = parentToolReference.clientRequestId;
    metadata[TASK_PARENT_TOOL_CALL_ID_KEY] = parentToolReference.toolCallId;
  }
  if (existingChildSession) {
    sqliteRun(
      "UPDATE sessions SET metadata_json = ?, title = COALESCE(title, ?), updated_at = datetime('now') WHERE id = ? AND user_id = ?",
      [JSON.stringify(metadata), childSessionTitle, childSessionId, userId],
    );
  } else {
    sqliteRun(
      `INSERT INTO sessions (id, user_id, messages_json, metadata_json, title) VALUES (?, ?, '[]', ?, ?)`,
      [childSessionId, userId, JSON.stringify(metadata), childSessionTitle],
    );
  }

  if (resumableTask?.sessionId) {
    // 派发即写 `running`（不能执行时写 `idle`），并且**必须**保持这个写法。
    //
    // 配额口径依赖它：`task/subagent-limits.ts` 的 `isActiveTaskChildSession` 用
    // `state_status === 'running' || 'paused'` 统计活跃子代理，`idle` 被当作终态、
    // 不占名额。若派发阶段不写 `running`，「已派发、执行体还没起来」的子代理就完全
    // 不计入上限——同批派发时前一个尚未计数，`maxActivePerRoot` 会直接失守。
    //
    // 代价是它与「起流」之间有一个空窗（后台路径经 `setTimeout(..., 0)`，前台路径
    // 也要先过一次任务图加载），期间没有在途流、没有运行时心跳。这个空窗由对账侧
    // 兜底：`session-runtime-state.ts` 的 `SESSION_DISPATCH_GRACE_SECONDS` 把
    // 「running + 无信号 + updated_at 在宽限期内」认作「执行体还没起来」，不改写、
    // 不判残留。超过宽限期仍无信号才按异常残留清理。
    sqliteRun(
      "UPDATE sessions SET state_status = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
      [canExecuteImmediately ? 'running' : 'idle', childSessionId, userId],
    );
    rollbackState.childTaskId = resumableTask.id;
    if (!childRequestData) {
      appendSessionMessage({
        sessionId: childSessionId,
        userId,
        role: 'user',
        content: [{ type: 'text', text: parsedData.prompt }],
        clientRequestId: `task:${requestToolCallId}`,
      });
    }

    taskManager.updateTask(graph, resumableTask.id, {
      assignedAgent: resolvedAgent.agentId,
      completedAt: undefined,
      description: parsedData.prompt,
      errorMessage: undefined,
      result: undefined,
      startedAt: canExecuteImmediately ? Date.now() : resumableTask.startedAt,
      status: canExecuteImmediately ? 'running' : 'pending',
      tags: taskTags,
      title: effectiveTaskDescription,
    });
    await taskManager.save(graph);
    // 写入父会话上下文：子代理中途停下（待批准 / 待回答）时，
    // `task/task-parent-auto-decision.ts` 需要父会话的原始请求数据来构造父级决策请求。
    if (
      shouldRunInBackground &&
      parentToolReference !== undefined &&
      executionContext?.requestData !== undefined
    ) {
      upsertTaskParentContext({
        childSessionId,
        parentSessionId: sessionId,
        requestData: executionContext.requestData,
        taskId: resumableTask.id,
        userId,
      });
    }

    publishSessionRunEvent(sessionId, {
      type: 'task_update',
      taskId: resumableTask.id,
      label: effectiveTaskDescription,
      status: shouldRunInBackground || canExecuteImmediately ? 'in_progress' : 'pending',
      assignedAgent: resolvedAgent.agentId,
      ...(category ? { category } : {}),
      ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
      sessionId: childSessionId,
      parentSessionId: sessionId,
    });

    return {
      kind: 'dispatched',
      childSessionId,
      childTaskId: resumableTask.id,
      canExecuteImmediately,
      shouldRunInBackground,
      childRequestData,
      status: shouldRunInBackground || canExecuteImmediately ? 'running' : 'pending',
    };
  }

  // 新建子会话同样写 `running`：理由见上方 resume 分支（配额口径依赖它，
  // 空窗由对账侧的派发宽限期兜底）。`updated_at` 一并推进，宽限期正是读这一列。
  sqliteRun(
    "UPDATE sessions SET state_status = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [canExecuteImmediately ? 'running' : 'idle', childSessionId, userId],
  );
  if (!childRequestData) {
    appendSessionMessage({
      sessionId: childSessionId,
      userId,
      role: 'user',
      content: [{ type: 'text', text: parsedData.prompt }],
      clientRequestId: `task:${requestToolCallId}`,
    });
  }

  const childTask = taskManager.addTask(graph, {
    title: effectiveTaskDescription,
    description: parsedData.prompt,
    status: 'pending',
    blockedBy: [],
    sessionId: childSessionId,
    assignedAgent: resolvedAgent.agentId,
    priority: 'medium',
    tags: taskTags,
    clientRequestId: resolveTaskGraphTurnClientRequestId(sessionId, executionContext) ?? undefined,
    // 工具结算前（pending / running 阶段）前端消息里没有 output，无法从输出
    // 解析子会话 id；parentToolCallId 是 tool call ↔ task 记录的唯一关联键，
    // 内联子代理卡片靠它在工具执行期间就能点击打开子会话预览。
    ...(parentToolReference
      ? { metadata: { parentToolCallId: parentToolReference.toolCallId } }
      : {}),
  });
  rollbackState.childTaskId = childTask.id;
  if (canExecuteImmediately) {
    taskManager.startTask(graph, childTask.id);
  }
  await taskManager.save(graph);
  // 同上前置条件：为父级决策路径留存父会话原始请求数据。
  if (
    shouldRunInBackground &&
    parentToolReference !== undefined &&
    executionContext?.requestData !== undefined
  ) {
    upsertTaskParentContext({
      childSessionId,
      parentSessionId: sessionId,
      requestData: executionContext.requestData,
      taskId: childTask.id,
      userId,
    });
  }

  publishSessionRunEvent(sessionId, {
    type: 'session_child',
    sessionId: childSessionId,
    parentSessionId: sessionId,
    title: childSessionTitle,
  });
  publishSessionRunEvent(sessionId, {
    type: 'task_update',
    taskId: childTask.id,
    label: effectiveTaskDescription,
    status: shouldRunInBackground ? 'in_progress' : 'pending',
    assignedAgent: resolvedAgent.agentId,
    ...(category ? { category } : {}),
    ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
    sessionId: childSessionId,
    parentSessionId: sessionId,
    ...(childTask.metadata ? { metadata: childTask.metadata } : {}),
  });

  return {
    kind: 'dispatched',
    childSessionId,
    childTaskId: childTask.id,
    canExecuteImmediately,
    shouldRunInBackground,
    childRequestData,
    status: shouldRunInBackground ? 'running' : 'pending',
  };
}

/**
 * 派发失败回滚（**锁外**执行）。
 *
 * `finalizeChildTaskRunSafely` 内部会重新 `load` 任务图并 `save`，在锁内重入互斥会死锁，
 * 因此调用方必须在 `withTaskGraphMutex` 返回之后才进来。优先走 finalize 以同时归位
 * 子会话状态并结算 task；任务图本身读不了（可能正是本次失败原因）时，至少把子会话
 * 从 `running` 归位。
 */
async function rollbackDispatchFailure(input: {
  error: unknown;
  parentSessionId: string;
  parentToolReference: { clientRequestId: string; toolCallId: string } | undefined;
  requestedSkills: string[] | undefined;
  resolvedAgent: ReturnType<typeof resolveDelegatedAgent>;
  rollbackState: DispatchRollbackState;
  taskCategory: string | undefined;
  taskTitle: string;
  userId: string;
}): Promise<void> {
  const { rollbackState } = input;
  const childSessionId = rollbackState.childSessionId;
  if (!childSessionId) {
    return;
  }
  try {
    if (rollbackState.childTaskId !== null) {
      await finalizeChildTaskRunSafely({
        assignedAgent: input.resolvedAgent.agentId,
        childSessionId,
        childClientRequestId: rollbackState.childClientRequestId,
        childTaskId: rollbackState.childTaskId,
        ...(input.parentToolReference ? { parentToolReference: input.parentToolReference } : {}),
        parentSessionId: input.parentSessionId,
        ...(input.requestedSkills ? { requestedSkills: input.requestedSkills } : {}),
        result: {
          pendingInteraction: false,
          statusCode: 500,
          summary: `子代理派发失败：${input.error instanceof Error ? input.error.message : String(input.error)}`,
        },
        ...(input.taskCategory ? { taskCategory: input.taskCategory } : {}),
        taskManager: new AgentTaskManagerImpl(),
        taskTitle: input.taskTitle,
        userId: input.userId,
      });
    } else {
      releaseChildSessionActiveSlot({ childSessionId, userId: input.userId });
    }
  } catch (rollbackError) {
    releaseChildSessionActiveSlot({ childSessionId, userId: input.userId });
    logGatewayWarn(
      `[task] 子代理派发失败回滚未完成（childSessionId=${childSessionId}）：${
        rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      }`,
    );
  }
}
