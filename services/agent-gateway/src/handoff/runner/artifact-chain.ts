/**
 * 260515-team-phase-c · T-02 / T-03 / T-04 / T-05
 * 260518-team-l1.3 改造 2/3 · substate 写入 + clarification 阻塞门禁
 *
 * c 层（PM1）产物链生成 + Constitution Check + handoff result 写入 +
 * [NEEDS CLARIFICATION] 解析与推送 + L1.3 wait-for-inbound 阻塞门禁。
 *
 * 流程：
 *   1. 收到 b→c handoff payload（含 rewrittenIntent / sourceIntent）
 *   2. 设置 substate='drafting_spec'，生成 spec.md 产物
 *   3. 设置 substate='spec_ready'；解析 [NEEDS CLARIFICATION]
 *      - 有标记 → 推送 escalation_request 到 reception inbox + 设置
 *        substate='clarifying'，**阻塞等待 clarification_answer**（L1.3 改造 3）
 *      - 收到回答后注入到 plan 输入中
 *   4. 设置 substate='drafting_plan'，生成 plan.md（注入 constitution + 答案）
 *   5. 设置 substate='plan_ready'；Constitution Check（软警告）
 *   6. 设置 substate='drafting_tasks'，生成 tasks.md
 *   7. 设置 substate='tasks_ready' → 'completed'
 *   8. 把 spec/plan/tasks artifact id 写入 handoff_records.result_json
 *   9. 完成 handoff
 *
 * Phase D 补全（260518）：
 *   - 阻塞门禁：wait-for-inbound 实现（默认 30 分钟超时，超时自动回 plan）
 *   - substate 写入贯穿全程
 */

import { randomUUID } from 'node:crypto';
import { PlanningFailure } from '../capability/planning-failure.js';
import { sqliteRun } from '../../infra/db.js';
import {
  loadReusableStageArtifact,
  persistPartialArtifactProgress,
  readPartialArtifactProgress,
} from './partial-artifact-progress.js';
import { publishTeamEvent } from '../bus/team-events-bus.js';
import type { HandoffRecord, HandoffRoleLayer } from '../store/handoff-store.js';
import { getTeamConstitution } from '../../team/team-constitution-store.js';
import { setSubstate, SUBSTATES_C } from '../store/substate-store.js';
import {
  ackInboundMessage,
  consumePendingControlSignal,
  consumePendingInboundMessage,
  discardPendingControlSignals,
  releaseInboundMessage,
  parseGrillClarificationAnswerPayload,
  submitInboundMessage,
} from '../store/inbound-store.js';
import type { InboundMessageRecord } from '../store/inbound-store.js';
import { assertCanWriteArtifactPhase } from '../capability/layer-capabilities.js';
import { writeTeamArtifactWorkspaceFile } from './artifact-workspace-files.js';
import {
  applyPm1GrillAnswers,
  buildConfirmedPm1GrillSeed,
  buildPm1GrillSeed,
  clearPm1Grill,
  formatGrillExhaustedReason,
  formatSettledAnswers,
  frontierToQuestions,
  persistPm1Grill,
  readPm1GrillTask,
} from './pm1-grill-runner.js';
import { readGrillConfirmation } from '../capability/grill-confirmation.js';
import { computeFrontier, isGrillExhausted, needsConfirmation } from '@openAwork/agent-core';
import { appendSessionMessageV2 } from '../../message/message-v2-adapter.js';
import { parseAllTasks } from '../capability/dispatch-package.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { buildAgentdocsOrchestratorPlanSystemPrompt } from '../../team-phase-c-content/agentdocs-orchestrator-contract.js';
import { resolveAgentdocsOrchestratorSkillContent } from '../../skill/agentdocs-orchestrator.js';
import { sleepWithAbortSignal } from './planning-completion.js';
import { buildExecutionFastPathArtifacts } from './execution-fast-path-artifacts.js';
import { createPlanningStageTracker, type PlanningStageTracker } from './planning-progress.js';
import {
  PLAN_VALIDATION_RULES,
  SPEC_VALIDATION_RULES,
  TASKS_VALIDATION_RULES,
  describeTasksValidationFailure,
  parsePlanParallelStreams,
  validatePlanOutput,
  validateSpecOutput,
  validateTasksOutput,
  type ValidationRule,
} from '../capability/planning-validation.js';

export { validatePlanOutput, validateSpecOutput, validateTasksOutput };

// ─── Types ──────────────────────────────────────────────────────────────────

export interface ArtifactChainInput {
  userId: string;
  sessionId: string;
  handoff: HandoffRecord;
  /** 用户原始意图（从 handoff payload 提取） */
  sourceIntent: string;
  /**
   * 注入规划 prompt 的原始意图文本；长输入落盘时为文件索引，缺省回退 `sourceIntent`。
   * 规则门禁 / 执行型快路径仍用 `sourceIntent`，不能用本字段替代。
   */
  promptSourceIntent?: string | null;
  /** 改写后意图 */
  rewrittenIntent: string;
  /** team workspace id（用于读 constitution） */
  teamWorkspaceId: string | null;
  /** LLM 调用函数（由调用方注入，方便测试 mock） */
  callLlm: (systemPrompt: string, userMessage: string) => Promise<string>;
  /** AbortSignal（来自 watcher.taskRunner）；用于长阻塞的 wait-for-inbound 退出 */
  signal?: AbortSignal;
  /**
   * 任务状态摘要（仅 resume 模式下提供）。
   * 包含已完成/未完成任务的状态信息，让 PM1 在生成 tasks 时能标注哪些已完成、
   * 哪些需要继续推进，而不是无差别地重新生成全部任务清单。
   */
  taskStatusSummary?: string | null;
  /**
   * 项目上下文摘要（技术栈、目录结构、关键约定等）。
   * 注入到 spec/plan/tasks 的 user message 中，让 LLM 在规划时能感知
   * 项目的实际架构，避免生成脱离项目实际的方案。
   */
  projectContext?: string | null;
  /**
   * 质量评审反馈（当 PM2 退回 PM1 重新规划时提供）。
   * 注入到 spec 的 user message 中，让 PM1 知道上次规划的具体问题，
   * 在重新规划时针对性地修正。
   */
  qualityFeedback?: string | null;
  /**
   * 执行型需求轻量路径：命中时用确定性模板生成合规的 spec/plan/tasks，
   * 不调用规划 LLM，直接交给 PM2 派发执行。
   */
  executionFastPath?: boolean;
}

export interface ArtifactChainResult {
  specArtifactId: string;
  planArtifactId: string;
  tasksArtifactId: string;
  clarifications: ClarificationItem[];
  constitutionWarnings: ConstitutionWarning[];
}

export interface ClarificationItem {
  id: string;
  question: string;
  context: string;
}

export interface ConstitutionWarning {
  clause: string;
  status: 'pass' | 'warning' | 'conflict';
  note: string;
}

// ─── [NEEDS CLARIFICATION] 解析 ─────────────────────────────────────────────

export function parseClarifications(content: string): ClarificationItem[] {
  const items: ClarificationItem[] = [];
  const re = /\[NEEDS CLARIFICATION:\s*([^\]]+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    items.push({
      id: randomUUID(),
      question: match[1]?.trim() ?? '',
      context: content.slice(Math.max(0, match.index - 80), match.index + match[0].length + 80),
    });
  }
  return items;
}

// ─── Constitution Check 解析 ─────────────────────────────────────────────────

export function parseConstitutionCheck(planContent: string): ConstitutionWarning[] {
  const warnings: ConstitutionWarning[] = [];
  // 按行匹配 Markdown 表格行：| clause | ✅/⚠️/❌ | note |
  const lines = planContent.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    // 跳过分隔行和表头
    if (trimmed.includes('---')) continue;
    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((c) => c.trim());
    if (cells.length < 3) continue;
    const clause = cells[0] ?? '';
    const statusRaw = cells[1] ?? '';
    const note = cells[2] ?? '';
    if (clause === '宪法条目' || clause === '') continue;
    let status: ConstitutionWarning['status'] = 'pass';
    if (statusRaw.includes('❌')) status = 'conflict';
    else if (statusRaw.includes('⚠️')) status = 'warning';
    else if (statusRaw.includes('✅')) status = 'pass';
    else continue; // 不含状态 emoji 的行跳过
    warnings.push({ clause, status, note });
  }
  return warnings;
}

// ─── Artifact 写入 ──────────────────────────────────────────────────────────

/**
 * 安全地将 PM1 层的 LLM 对话消息写入 message_v2，确保 recovery API 能拉取到
 * PM1 session 的完整对话历史。失败只 warn 不阻塞主流程。
 *
 * PM1 层使用 requestWorkflowLlmCompletion（辅助 LLM 路径）而非 stream 管线，
 * 所以消息不会自动持久化——需要显式写入。每步 LLM 调用（spec/plan/tasks）
 * 都应配套写入 user 消息（输入）+ assistant 消息（LLM 输出），让前端在
 * team 页面的"层级消息汇总"中能看到 PM1 的完整规划和设计过程。
 */
function safeAppendPm1Message(input: Parameters<typeof appendSessionMessageV2>[0]): void {
  try {
    appendSessionMessageV2(input);
  } catch (err) {
    logGatewayWarn(
      `[artifact-chain] appendSessionMessageV2 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 记录 PM1 层一次完整的 LLM 对话回合（user 输入 + assistant 输出）。
 * 使用 handoffId + step 作为 clientRequestId 的幂等键，避免重试导致重复写入。
 */
function persistPm1LlmTurn(input: {
  userId: string;
  sessionId: string;
  handoffId: string;
  step: string;
  userMessage: string;
  assistantContent: string;
  agentId?: string;
}): void {
  const requestKey = `pm1:${input.handoffId}:${input.step}`;
  const effectiveAgentId = input.agentId ?? 'cassandra';
  // PM1 的 LLM 对话中，user 消息是系统注入的（非用户直接输入）。
  // 用 agentId='system-pm1' 标记，让前端能区分"系统注入的规划输入"和"用户真实对话"，
  // 避免前端把 PM1 的 LLM 对话展示为"用户和 AI 的对话"（看起来像自言自语）。
  safeAppendPm1Message({
    sessionId: input.sessionId,
    userId: input.userId,
    role: 'user',
    content: [{ type: 'text', text: input.userMessage }],
    clientRequestId: `${requestKey}:user`,
    agentId: 'system-pm1',
  });
  safeAppendPm1Message({
    sessionId: input.sessionId,
    userId: input.userId,
    role: 'assistant',
    content: [{ type: 'text', text: input.assistantContent }],
    clientRequestId: `${requestKey}:assistant`,
    agentId: effectiveAgentId,
  });
}

function createArtifact(input: {
  userId: string;
  sessionId: string;
  type: string;
  title: string;
  content: string;
  phase: string;
  teamWorkspaceId: string | null;
  parentArtifactId: string | null;
  /** 调用方所属层（用于 capability guard）。artifact-chain 内调用统一传 'pm1'。 */
  roleLayer: HandoffRoleLayer;
}): string {
  // L1.4 Guard #4: 检查该层是否允许写入此 phase 的 artifact
  assertCanWriteArtifactPhase({
    roleLayer: input.roleLayer,
    phase: input.phase,
    userId: input.userId,
    sessionId: input.sessionId,
  });

  const id = randomUUID();
  sqliteRun(
    `INSERT INTO artifacts (
       id, session_id, user_id, type, title, content, version,
       phase, team_workspace_id, parent_artifact_id
     ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [
      id,
      input.sessionId,
      input.userId,
      input.type,
      input.title,
      input.content,
      input.phase,
      input.teamWorkspaceId,
      input.parentArtifactId,
    ],
  );
  // 同步落一份到工作区 `.agentdocs/<phase>.md`：文件 tab / converge / 下游 read 工具
  // 都以工作区文件为准，只写 artifacts 表它们看不见。
  writeTeamArtifactWorkspaceFile({
    sessionId: input.sessionId,
    phase: input.phase,
    content: input.content,
  });
  return id;
}

// ─── Handoff result 写入 ────────────────────────────────────────────────────

function writeHandoffResult(handoffId: string, result: unknown): void {
  sqliteRun(
    `UPDATE handoff_records SET result_json = ?, updated_at = datetime('now') WHERE id = ?`,
    [JSON.stringify(result), handoffId],
  );
}

// ─── 输出校验 + 重试 + 程序化兜底 ─────────────────────────────────────────

function validateOutput(
  content: string,
  rules: ValidationRule[],
): { ok: boolean; failed: string[] } {
  const failed = rules.filter((r) => !r.check(content)).map((r) => r.name);
  return { ok: failed.length === 0, failed };
}

/**
 * 修正预算耗尽后停止本轮规划，禁止使用占位内容冒充成功产物。
 */
function applyPatches(content: string, rules: ValidationRule[]): string {
  const validation = validateOutput(content, rules);
  const diagnostics =
    rules === TASKS_VALIDATION_RULES
      ? describeTasksValidationFailure(content, validation.failed)
      : null;
  const detail = diagnostics ? `（${diagnostics.slice(0, 400)}）` : '';
  throw new PlanningFailure(
    `规划校验失败：${validation.failed.join('、')}${detail}`,
    'recoverable',
  );
}

/**
 * 带重试的 LLM 调用：
 *   1. 可重试错误（429/503/502/overloaded/unavailable/network/invalid json）→ 指数退避重试（5s/10s/20s/30s）
 *   2. 不可重试错误 → 直接抛出
 *   3. 格式校验不通过 → 最多 3 轮 LLM 修正
 *   4. 3 轮后仍不通过 → PlanningFailure，等待用户介入
 */
function createArtifactPlanningTracker(
  input: ArtifactChainInput,
  stage: string,
  stageLabel: string,
): PlanningStageTracker {
  return createPlanningStageTracker({
    userId: input.userId,
    handoffId: input.handoff.id,
    fromSessionId: input.handoff.fromSessionId,
    sessionId: input.sessionId,
    layer: 'pm1',
    stage,
    stageLabel,
  });
}

async function callLlmWithRetry(
  callLlm: ArtifactChainInput['callLlm'],
  systemPrompt: string,
  userMessage: string,
  rules: ValidationRule[],
  options: {
    signal?: AbortSignal;
    tracker: PlanningStageTracker;
  },
): Promise<string> {
  const { signal, tracker } = options;
  let completed = false;

  // 复用项目的 classifyUpstreamError 做精确的错误分类
  let classifyFn: ((err: unknown) => { retryable: boolean }) | null = null;
  try {
    const mod = await import('../../provider/retry-classify.js');
    classifyFn = mod.classifyUpstreamError;
  } catch {
    // 模块不可用时降级到正则匹配
  }

  const isRetryableError = (err: unknown): boolean => {
    // 规划层自身抛出的 PlanningFailure（校验失败 / 超时等）不是瞬时上游错误，
    // 不再叠加重试，直接交给 watcher 终止并给出可操作原因。
    if (err instanceof PlanningFailure) return false;
    if (classifyFn) {
      try {
        const classification = classifyFn(err);
        if (classification.retryable) return true;
      } catch {
        // 分类失败降级到正则
      }
    }
    // 降级正则匹配：覆盖所有可重试的服务端临时错误
    // 同时检查 message、name 和 toString()，因为上游客户端的错误对象
    // 可能把关键信息放在 name 而非 message 中（如 AI_JSONParseError）
    const errStr = [
      err instanceof Error ? err.message : '',
      err instanceof Error ? err.name : '',
      String(err),
    ].join(' ');
    return /429|too many requests|rate.?limit|503|502|500|service.*unavailable|temporarily.*unavailable|bad gateway|gateway.*timeout|internal.*server.*error|overloaded|exhausted|invalid.*json|json.*parse|JSONParse|ECONNRESET|ETIMEDOUT|fetch.*failed|network.*error|socket.*hang/i.test(
      errStr,
    );
  };

  const invoke = async (system: string, message: string): Promise<string> => {
    signal?.throwIfAborted();
    tracker.beginAttempt();
    return callLlm(system, message);
  };

  const waitForRetry = async (delayMs: number, reason: string): Promise<void> => {
    signal?.throwIfAborted();
    if (delayMs > 0) {
      tracker.waitRetry({ delayMs, reason });
    }
    await sleepWithAbortSignal(delayMs, signal);
  };

  // 通用指数退避重试：最多 4 次（首次立即，后续 10s/20s/30s/40s）
  // 注意：调用方在调 retryWithBackoff 前通常已等了 5 秒，所以首次重试是立即的
  const retryWithBackoff = async (fn: () => Promise<string>): Promise<string> => {
    const delays = [0, 10_000, 20_000, 30_000];
    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
        if (!isRetryableError(err)) {
          // 不可重试的错误直接抛出
          throw err;
        }
        if (attempt < delays.length) {
          const delay = delays[attempt]!;
          const reason = err instanceof Error ? err.message : String(err);
          logGatewayWarn(
            `[artifact-chain] LLM 调用失败（${reason}），${delay / 1000} 秒后重试（第 ${attempt + 1}/${delays.length} 次）…`,
          );
          await waitForRetry(delay, reason);
        }
      }
    }
    throw lastErr;
  };

  try {
    let first: string;
    try {
      first = await invoke(systemPrompt, userMessage);
    } catch (networkErr) {
      if (signal?.aborted) throw networkErr;
      const reason = networkErr instanceof Error ? networkErr.message : String(networkErr);

      if (isRetryableError(networkErr)) {
        // 可重试错误：先等 5 秒再开始指数退避重试（避免立即重试加剧限流）
        logGatewayWarn(`[artifact-chain] LLM 服务暂时不可用（${reason}），5 秒后开始指数退避重试…`);
        await waitForRetry(5_000, reason);
        first = await retryWithBackoff(() => invoke(systemPrompt, userMessage));
      } else {
        // 其他异常：不重试，直接抛出
        throw networkErr;
      }
    }

    // ─── 格式校验 + 多轮修正重试 ──────────────────────────────────────────
    // LLM 偶尔会漏掉某些必填章节（如 SC-XXX 编号、## 架构守卫 等）。
    // 这里做最多 3 轮格式修正：每轮追加更具体的缺失项提示，让 LLM 精确补全。
    // 这样能在 PM1 层就拦截绝大多数格式问题，避免被 PM2 退回浪费往返时间。
    const MAX_FORMAT_RETRIES = 3;
    let currentContent = first;
    for (let formatAttempt = 0; formatAttempt < MAX_FORMAT_RETRIES; formatAttempt++) {
      const validation = validateOutput(currentContent, rules);
      if (validation.ok) {
        completed = true;
        return currentContent;
      }

      // 构建越来越具体的修正提示
      const missingItems = validation.failed.join('、');
      const escalationPrefix =
        formatAttempt === 0
          ? '⚠️ 上一次输出格式不合格'
          : formatAttempt === 1
            ? '🔴 第二次输出仍格式不合格'
            : '🔴🔴 最后一次修正机会，格式仍不合格';
      const ruleHints: Record<string, string> = {
        任务图具备并行度:
          '任务数 ≥ 4 时必须形成可并行批次：4–8 个任务至少 2 个可同时就绪，9–12 个至少 3 个，13 个及以上至少 4 个；禁止把所有任务写成 T001→T002→T003… 的单链（每个任务只依赖上一个）。请只保留真实共享文件/契约前置依赖，把文件清单互不重叠的独立模块或用户故事拆成共同依赖前置基础任务的 [P] 并行任务，并把集成收口/验证任务放到最后统一依赖前面并行任务。',
        任务粒度合理:
          '小改动不得过度拆分：本轮仅改动 ≤3 个源文件（文档 / 测试文件不计入）时必须收敛为 1–3 个任务（优先 1–2 个），把实现、测试与文档合并进同一任务或同一任务的验收项；不要按文件 / 测试 / 文档 / QA 单独拆成 4+ 个任务，也不要为凑并行度硬拆小改动。',
        复杂度评估字段完整:
          '“## 复杂度评估”必须同时写出七个维度：atomic_steps（原子步骤数）、parallel_streams（并行流）、persistence_needed（需要持久化计划及原因）、runtime_needed（需要独立运行时及原因）、executor_capabilities（执行器能力）、chosen_mode（路由结论）、routing_rationale（路由依据）；缺一不可，且 parallel_streams 必须与后续并行任务设计一致。',
        任务结构符合派发约定:
          '每个任务必须：编号唯一且只能引用前面已出现的任务作为 [DEPS]（不能自依赖、前向依赖或引用未知 ID）；标题必须是“[文件/模块路径] 动作 - 预期结果”；不要把任务拆成“确认/调研/分析/评估/梳理/整理/规划”等步骤性子任务。',
        共享文件仅由收口任务负责:
          '全局共享文件只能由单一任务负责且不得与其他任务同批执行：tsconfig / 构建配置 / 路由与模块注册表 / 包级 index 入口等交给最后的集成收口任务；package.json / lockfile / Cargo.toml 等依赖清单在无依赖升级时归收口任务，若 plan 要求依赖升级则归显式 Phase 0 任务并让后续任务用 [DEPS] 指向它；[P] 并行任务的文件清单只能包含自己独占的业务文件，禁止在并行任务里写全局共享文件。模块目录内的局部 index.ts / mod.rs 属于该模块自己的文件，可由对应模块任务独占，不要误移交收口任务。',
        任务包含检查点:
          '每个用户故事 / Phase 收尾必须单独写一行 `**检查点**：...`（粗体标签 + 中文冒号）',
        任务包含验收与验证字段:
          '任务清单里的**每一个** `- [ ] Txxx` 任务块都必须包含 `**验收**：...`、`**依赖**：...`、`**验证**：...` 三行（即使无依赖也要写 `**依赖**：无`）',
        包含任务列表: '必须输出 `- [ ] T001 ...` 形式的任务列表（使用 `- [ ]` 复选框语法）',
        任务包含文件路径格式:
          '每个任务行必须形如 `- [ ] T001 [KIND:build] [SURFACE:cross-cutting] [路径] 动作 - 预期结果`',
        任务包含文件清单:
          '每个任务块必须带 `**文件**：` 清单，并用 `- Create/Modify/Test: `路径`` 列出全部文件',
        '任务包含 KIND 标记': '每个任务行必须带 `[KIND:build|fix|refactor|review|verify|docs]`',
        '任务包含 SURFACE 标记':
          '每个任务行必须带 `[SURFACE:ui|backend|workflow|data|integration|cross-cutting]`',
        任务正文完整:
          '上一次输出在中途被截断（半句话 / 缺少收尾章节）；请从头完整输出整份 tasks.md，包含计划中的全部任务、检查点与结尾章节',
      };
      const concreteHints = validation.failed
        .map((name) => ruleHints[name])
        .filter((hint): hint is string => Boolean(hint));
      const taskDiagnostics = describeTasksValidationFailure(currentContent, validation.failed);
      if (taskDiagnostics) {
        concreteHints.push(taskDiagnostics);
      }
      const hintBlock =
        concreteHints.length > 0
          ? `\n\n具体修正要求：\n${concreteHints.map((hint, index) => `${index + 1}. ${hint}`).join('\n')}`
          : '';
      const retryHint = `\n\n${escalationPrefix}（缺少：${missingItems}）。${hintBlock}\n\n请严格按照模板结构重新输出完整内容，必须包含上述缺失的章节/标记。不要省略任何部分，不要说"见上文"，直接输出完整文档。`;

      try {
        currentContent = await retryWithBackoff(() =>
          invoke(systemPrompt, userMessage + retryHint),
        );
      } catch (networkErr) {
        if (signal?.aborted) throw networkErr;
        // 修正失败后停止，不伪造可验收内容。
        logGatewayWarn(
          `[artifact-chain] 格式重试 ${formatAttempt + 1} 失败：${networkErr instanceof Error ? networkErr.message : String(networkErr)}，停止自动规划。`,
        );
        return applyPatches(currentContent, rules);
      }
    }

    // 修正预算耗尽后明确失败，watcher 不得使用历史产物继续派发。
    const finalValidation = validateOutput(currentContent, rules);
    if (!finalValidation.ok) {
      console.warn(
        `[artifact-chain] LLM 经 ${MAX_FORMAT_RETRIES} 轮格式修正后仍不通过校验（缺失：${finalValidation.failed.join('、')}），停止自动规划。`,
      );
      const preview =
        currentContent.length > 4500
          ? `${currentContent.slice(0, 3500)}\n...（中间省略）...\n${currentContent.slice(-1000)}`
          : currentContent;
      logGatewayWarn(
        `[artifact-chain] 校验失败输出预览（长度 ${currentContent.length}）：\n${preview}`,
      );
      return applyPatches(currentContent, rules);
    }
    completed = true;
    return currentContent;
  } finally {
    if (completed) {
      tracker.complete();
    } else {
      tracker.fail();
    }
  }
}

// ─── 主流程 ─────────────────────────────────────────────────────────────────

/**
 * 默认 clarification 阻塞超时（3 分钟）。
 * 超时后回退："视为用户不回答，使用 LLM 默认假设继续"——避免无限挂起。
 * 原为 30 分钟，但实际体验中 3 分钟已足够让用户回答，过长会导致整条链路
 * 卡住（PM1 running → PM2 等不到 → executor 等不到 → 用户看到卡顿）。
 */
const DEFAULT_CLARIFICATION_TIMEOUT_MS = 3 * 60 * 1000;
/** 轮询 inbound 的间隔。受 OPENAWORK_TEAM_INBOUND_POLL_MS 控制（测试可调小）。 */
function getInboundPollIntervalMs(): number {
  const raw = globalThis.process?.env['OPENAWORK_TEAM_INBOUND_POLL_MS'];
  const v = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(v) && v > 0 ? v : 500;
}
function getClarificationTimeoutMs(): number {
  const raw = globalThis.process?.env['OPENAWORK_TEAM_CLARIFICATION_TIMEOUT_MS'];
  const v = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_CLARIFICATION_TIMEOUT_MS;
}

interface CollectedClarificationAnswer {
  questionId: string | null;
  answer: string;
  receivedAt: string;
}

function extractClarificationAnswer(
  message: InboundMessageRecord,
): CollectedClarificationAnswer | null {
  if (message.messageType === 'clarification_answer') {
    const payload = (message.payload ?? {}) as Record<string, unknown>;
    // grill 载荷带 questionId（= 决策树节点 id）；旧纯文本载荷没有，需保留兜底分支。
    const grillAnswer = parseGrillClarificationAnswerPayload(payload);
    if (grillAnswer) {
      return {
        questionId: grillAnswer.questionId,
        answer: grillAnswer.answer,
        receivedAt: message.createdAt,
      };
    }
    const answerText = typeof payload['answer'] === 'string' ? payload['answer'] : '';
    const questionId = typeof payload['questionId'] === 'string' ? payload['questionId'] : null;
    return answerText.trim()
      ? { questionId, answer: answerText, receivedAt: message.createdAt }
      : null;
  }

  if (message.messageType === 'user_input') {
    const payload = (message.payload ?? {}) as Record<string, unknown>;
    const text = typeof payload['text'] === 'string' ? payload['text'] : '';
    return text.trim() ? { questionId: null, answer: text, receivedAt: message.createdAt } : null;
  }

  return null;
}

async function sleepForNextInboundPoll(pollIntervalMs: number, deadline: number): Promise<void> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remainingMs)));
}

/**
 * 阻塞等待 clarification_answer 入库，或超时 / cancel 后退出。
 *
 * 返回所有收到的回答（按时间顺序）。
 *   - clarifications.length 不必等同 answers.length（用户可能合并回答多个问题）
 *   - 收到 cancel_signal → 抛 'cancelled'，由上层转 failed
 *   - 超时 → 返回空数组（上层用 LLM 默认值继续）
 */
async function waitForClarificationAnswers(input: {
  sessionId: string;
  expectedCount: number;
  signal: AbortSignal;
  persistAnswer: (answer: CollectedClarificationAnswer) => void;
}): Promise<CollectedClarificationAnswer[]> {
  const collected: CollectedClarificationAnswer[] = [];
  const deadline = Date.now() + getClarificationTimeoutMs();
  const pollIntervalMs = getInboundPollIntervalMs();
  let loopIteration = 0;
  let paused = false;

  while (Date.now() < deadline) {
    if (input.signal.aborted) {
      throw new Error('aborted');
    }

    if (paused) {
      {
        const controlMessage = consumePendingControlSignal({
          toSessionId: input.sessionId,
          loopIteration,
        });

        if (controlMessage?.messageType === 'cancel_signal') {
          throw new Error('cancelled-by-inbound');
        }
        if (controlMessage?.messageType === 'resume_signal') {
          paused = false;
          loopIteration += 1;
          continue;
        }
        if (controlMessage?.messageType === 'pause_signal') {
          loopIteration += 1;
          await sleepForNextInboundPoll(pollIntervalMs, deadline);
          continue;
        }
      }

      loopIteration += 1;
      await sleepForNextInboundPoll(pollIntervalMs, deadline);
      continue;
    }

    const message = consumePendingInboundMessage({
      toSessionId: input.sessionId,
      loopIteration,
    });
    if (message) {
      if (message.messageType === 'cancel_signal') {
        throw new Error('cancelled-by-inbound');
      }
      if (message.messageType === 'pause_signal') {
        paused = true;
        loopIteration += 1;
        await sleepForNextInboundPoll(pollIntervalMs, deadline);
        continue;
      }
      if (message.messageType === 'resume_signal') {
        loopIteration += 1;
        continue;
      }

      const leaseToken = message.leaseToken;
      if (!leaseToken) throw new PlanningFailure('业务消息缺少消费租约');
      try {
        const answer = extractClarificationAnswer(message);
        if (!answer) throw new PlanningFailure('澄清答案载荷无效');
        input.persistAnswer(answer);
        if (!ackInboundMessage({ messageId: message.id, leaseToken })) {
          throw new PlanningFailure('澄清答案消费租约已失效');
        }
        collected.push(answer);
      } catch (err) {
        releaseInboundMessage({
          messageId: message.id,
          leaseToken,
          lastError: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      if (collected.length >= input.expectedCount) break;

      loopIteration += 1;
      continue;
    }

    loopIteration += 1;
    await sleepForNextInboundPoll(pollIntervalMs, deadline);
  }

  return collected;
}

export async function runArtifactChain(input: ArtifactChainInput): Promise<ArtifactChainResult> {
  // handoff 单飞入口：清掉上一个执行遗留的 pending 控制信号。cancel_signal 没有 TTL，
  // 上次取消 / 级联取消留下的信号若不清掉，会在这里的澄清等待循环（以及后续任何
  // 新执行）里立即触发 cancelled-by-inbound，导致 pm1 每次刚启动就被取消。
  try {
    const discarded = discardPendingControlSignals({
      toSessionId: input.sessionId,
      // 只清上一轮遗留；本轮开始前刚写入的取消信号仍要留给澄清等待循环处理。
      beforeMs: Date.now() - 5_000,
    });
    if (discarded > 0) {
      logGatewayWarn(
        `[artifact-chain] 清理陈旧团队控制信号 ${discarded} 条（session=${input.sessionId}）`,
      );
    }
  } catch (error) {
    logGatewayWarn(
      '[artifact-chain] 清理陈旧团队控制信号失败（不阻塞规划）：',
      error instanceof Error ? error.message : String(error),
    );
  }

  const { SPEC_TEMPLATE_SYSTEM_INSTRUCTION } = await import('../../team-phase-c-content/index.js');
  const { PLAN_SYSTEM_INSTRUCTION, TASKS_SYSTEM_INSTRUCTION } =
    await import('../../team-phase-c-content/index.js');

  const setC = (substate: (typeof SUBSTATES_C)[keyof typeof SUBSTATES_C]) => {
    setSubstate({
      sessionId: input.sessionId,
      substate,
      userId: input.userId,
      roleLayer: 'pm1',
    });
  };

  // 任务方案（plan / tasks）遵循内置 skill `agentdocs-orchestrator`：
  // 静态合同已随 PM1 指令给出；这里再把会话 effective skill 中的技能正文追加进系统提示
  // （技能缺失 / 禁用时仍按静态合同执行，不阻塞规划）。
  const agentdocsOrchestratorSkillContent = resolveAgentdocsOrchestratorSkillContent(
    input.sessionId,
  );
  const callPlanLlm: ArtifactChainInput['callLlm'] = (systemPrompt, userMessage) =>
    input.callLlm(
      buildAgentdocsOrchestratorPlanSystemPrompt(systemPrompt, agentdocsOrchestratorSkillContent),
      userMessage,
    );

  // ─── 执行型轻量路径：确定性模板 + 不调用规划 LLM ──────────────────────────
  if (input.executionFastPath && !input.qualityFeedback) {
    setC(SUBSTATES_C.DRAFTING_SPEC);
    const bundle = buildExecutionFastPathArtifacts({
      sourceIntent: input.sourceIntent,
      rewrittenIntent: input.rewrittenIntent,
    });
    const specArtifactId = createArtifact({
      userId: input.userId,
      sessionId: input.sessionId,
      type: 'markdown',
      title: `spec: ${input.rewrittenIntent.slice(0, 60)}`,
      content: bundle.spec,
      phase: 'spec',
      teamWorkspaceId: input.teamWorkspaceId,
      parentArtifactId: null,
      roleLayer: 'pm1',
    });
    setC(SUBSTATES_C.SPEC_READY);
    setC(SUBSTATES_C.DRAFTING_PLAN);
    const planArtifactId = createArtifact({
      userId: input.userId,
      sessionId: input.sessionId,
      type: 'markdown',
      title: `plan: ${input.rewrittenIntent.slice(0, 60)}`,
      content: bundle.plan,
      phase: 'plan',
      teamWorkspaceId: input.teamWorkspaceId,
      parentArtifactId: specArtifactId,
      roleLayer: 'pm1',
    });
    setC(SUBSTATES_C.PLAN_READY);
    setC(SUBSTATES_C.DRAFTING_TASKS);
    const tasksArtifactId = createArtifact({
      userId: input.userId,
      sessionId: input.sessionId,
      type: 'markdown',
      title: `tasks: ${input.rewrittenIntent.slice(0, 60)}`,
      content: bundle.tasks,
      phase: 'tasks',
      teamWorkspaceId: input.teamWorkspaceId,
      parentArtifactId: planArtifactId,
      roleLayer: 'pm1',
    });
    setC(SUBSTATES_C.TASKS_READY);
    writeHandoffResult(input.handoff.id, {
      fastPath: true,
      specArtifactId,
      planArtifactId,
      tasksArtifactId,
      clarifications: [],
      clarificationAnswers: [],
      constitutionWarnings: [],
    });
    safeAppendPm1Message({
      sessionId: input.sessionId,
      userId: input.userId,
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: '⚡ 识别为执行型操作，已走轻量直达路径生成最小规划产物，跳过三段 LLM 规划并直接交给 PM2 派发执行。',
        },
      ],
      clientRequestId: `pm1:${input.handoff.id}:fast-path`,
      agentId: 'cassandra',
    });
    setC(SUBSTATES_C.COMPLETED);
    return {
      specArtifactId,
      planArtifactId,
      tasksArtifactId,
      clarifications: [],
      constitutionWarnings: [],
    };
  }

  // ─── Step 1: 生成 spec（中断重试时复用已落库的有效阶段产物） ──────────────
  setC(SUBSTATES_C.DRAFTING_SPEC);
  const projectContextBlock = input.projectContext
    ? `\n\n---\n\n**项目上下文**（请在规划时参考实际项目结构和技术栈）：\n${input.projectContext}`
    : '';
  const qualityFeedbackBlock = input.qualityFeedback
    ? `\n\n---\n\n⚠️ **质量评审反馈（上次规划被退回，请根据以下反馈修正）**：\n${input.qualityFeedback}`
    : '';
  const partialProgress = input.qualityFeedback
    ? {}
    : readPartialArtifactProgress(input.handoff.id);
  const reusedSpec = loadReusableStageArtifact({
    artifactId: partialProgress.specArtifactId,
    userId: input.userId,
    validate: (content) => validateSpecOutput(content).ok,
  });
  let specContent: string;
  let specArtifactId: string;
  if (reusedSpec) {
    specContent = reusedSpec.content;
    if (reusedSpec.sessionId !== input.sessionId) {
      // 重试换了新的 PM1 会话：在当前会话重建一份产物，避免旧会话删除后
      // 级联带走产物、或当前会话的产物列表看不到已复用的 spec。
      specArtifactId = createArtifact({
        userId: input.userId,
        sessionId: input.sessionId,
        type: 'markdown',
        title: `spec: ${input.rewrittenIntent.slice(0, 60)}`,
        content: specContent,
        phase: 'spec',
        teamWorkspaceId: input.teamWorkspaceId,
        parentArtifactId: null,
        roleLayer: 'pm1',
      });
      persistPartialArtifactProgress(input.handoff.id, { specArtifactId });
    } else {
      specArtifactId = reusedSpec.id;
      writeTeamArtifactWorkspaceFile({
        sessionId: input.sessionId,
        phase: 'spec',
        content: specContent,
      });
    }
    logGatewayWarn(
      `[artifact-chain] 复用上次中断的 spec 产物（artifact=${specArtifactId.slice(0, 8)}），跳过重新生成`,
    );
    setC(SUBSTATES_C.SPEC_READY);
  } else {
    const specUserMessage = `用户意图：${input.rewrittenIntent}\n\n原始表述：${input.promptSourceIntent ?? input.sourceIntent}${projectContextBlock}${qualityFeedbackBlock}`;
    specContent = await callLlmWithRetry(
      input.callLlm,
      SPEC_TEMPLATE_SYSTEM_INSTRUCTION,
      specUserMessage,
      SPEC_VALIDATION_RULES,
      {
        signal: input.signal,
        tracker: createArtifactPlanningTracker(input, 'spec', '生成规格 Spec'),
      },
    );

    // 持久化 spec 步骤的 LLM 对话到 message_v2
    persistPm1LlmTurn({
      userId: input.userId,
      sessionId: input.sessionId,
      handoffId: input.handoff.id,
      step: 'spec',
      userMessage: specUserMessage,
      assistantContent: specContent,
    });

    specArtifactId = createArtifact({
      userId: input.userId,
      sessionId: input.sessionId,
      type: 'markdown',
      title: `spec: ${input.rewrittenIntent.slice(0, 60)}`,
      content: specContent,
      phase: 'spec',
      teamWorkspaceId: input.teamWorkspaceId,
      parentArtifactId: null,
      roleLayer: 'pm1',
    });
    persistPartialArtifactProgress(input.handoff.id, { specArtifactId });
    setC(SUBSTATES_C.SPEC_READY);
  }

  // ─── Step 2: grill 多轮澄清（frontier 引擎 + 确认门控，260914·T-12） ──────
  // 触发：spec 标记了 [NEEDS CLARIFICATION]（需要 AI 规划明确提出的澄清项）。
  // 「高影响意图是否先 grill」由接待层路由 AI 统一判定（decision=GRILL），
  // PM1 不再用关键词/分级规则对 sourceIntent 做二次判定，避免绕过 AI 误卡用户。
  // 问题来源统一走 agent-core 决策树；网关侧不实现澄清算法（§5.1 SSOT 铁律）。
  const allClarifications = parseClarifications(specContent);
  const grillTriggered = allClarifications.length > 0;
  // 质量评审退回的重规划沿用既有共识，不重复拷问用户。
  const isQualityRevision =
    typeof input.qualityFeedback === 'string' && input.qualityFeedback.trim().length > 0;

  // reception 已确认的共识随 handoff payload 传播过来：pm1 复用同一份已确认共识，
  // 直接置为已确认态并跳过本轮 grill（跨层单次确认，P4）。
  const receptionConfirmed = readGrillConfirmation(input.handoff.payload);

  // 轮次态恢复（G5）：同一意图续跑、或质量退回的重规划，复用已持久化决策树，不重复问已答节点。
  const persistedGrill = readPm1GrillTask(input.sessionId);
  const resumableGrillState =
    persistedGrill !== null &&
    (persistedGrill.intent === input.rewrittenIntent || isQualityRevision)
      ? persistedGrill.state
      : null;
  let grillState =
    resumableGrillState ??
    (receptionConfirmed
      ? buildConfirmedPm1GrillSeed(input.rewrittenIntent, receptionConfirmed)
      : buildPm1GrillSeed(input.rewrittenIntent));
  const grillAlreadyConfirmed = grillState.confirmedAt !== undefined;
  const clarificationAnswers: CollectedClarificationAnswer[] = [];

  // 传播来的确认态需要落库，供后续质量退回的重规划复用（不重复提问、也不丢答案）。
  if (receptionConfirmed && resumableGrillState === null) {
    persistPm1Grill(input.sessionId, grillState, input.rewrittenIntent);
  }

  if (grillTriggered && !isQualityRevision && !grillAlreadyConfirmed) {
    persistPm1Grill(input.sessionId, grillState, input.rewrittenIntent);
    const MAX_GRILL_ROUNDS = 6;

    for (let round = 0; round < MAX_GRILL_ROUNDS; round += 1) {
      if (isGrillExhausted(grillState)) break;
      const frontier = computeFrontier(grillState);
      if (frontier.length === 0) break;

      const awaitingConfirmation = needsConfirmation(grillState);
      const questions = frontierToQuestions(grillState);
      setC(awaitingConfirmation ? SUBSTATES_C.AWAITING_CONFIRMATION : SUBSTATES_C.CLARIFYING);

      publishTeamEvent({
        type: 'artifact.needs-clarification',
        taskId: input.handoff.id,
        sessionId: input.sessionId,
        layer: 'pm1',
        timestamp: Date.now(),
        payload: { clarifications: questions, specArtifactId, round, awaitingConfirmation },
        userId: input.userId,
      });

      // 反向写 escalation_request 到 reception inbox（让 b 在 UI 渲染问题）；失败不阻塞主流程。
      try {
        submitInboundMessage({
          userId: input.userId,
          toSessionId: input.handoff.fromSessionId,
          fromRoleLayer: 'pm1',
          messageType: 'escalation_request',
          payload: {
            fromLayer: 'pm1',
            fromSessionId: input.sessionId,
            reason: 'needs_clarification',
            escalationRound: round,
            awaitingConfirmation,
            context: awaitingConfirmation
              ? 'c 层已完成本轮全部澄清，等待用户对共识的显式确认。'
              : `c 层第 ${round + 1} 轮 frontier 共 ${frontier.length} 个待澄清问题`,
            questions,
            suggestedActions: awaitingConfirmation
              ? [
                  { label: '确认', action: 'confirm' },
                  { label: '需修改', action: 'reject' },
                ]
              : [{ label: '回答澄清问题', action: 'answer' }],
          },
        });
      } catch (err) {
        logGatewayWarn(
          `[artifact-chain] escalation_request inbox 写入失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }

      let roundAnswers: CollectedClarificationAnswer[] = [];
      try {
        roundAnswers = await waitForClarificationAnswers({
          sessionId: input.sessionId,
          expectedCount: frontier.length,
          signal: input.signal ?? new AbortController().signal,
          persistAnswer: (answer) => {
            const nextState = applyPm1GrillAnswers(grillState, [
              {
                nodeId: answer.questionId ?? '',
                answer: answer.answer,
              },
            ]);
            persistPm1Grill(input.sessionId, nextState, input.rewrittenIntent);
            grillState = nextState;
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message === 'cancelled-by-inbound' || message === 'aborted') {
          clearPm1Grill(input.sessionId);
          setC(SUBSTATES_C.CANCELLED);
          throw err;
        }
        logGatewayWarn(`[artifact-chain] clarification 等待异常：${message}`);
        throw err;
      }

      if (roundAnswers.length === 0) {
        // 确认门控是硬约束（文档 §5.2）：未获显式确认不得产出任何执行副作用，
        // 故确认轮超时视为「grill 未完成」直接失败，而非降级放行。
        if (awaitingConfirmation) {
          setC(SUBSTATES_C.FAILED);
          throw new PlanningFailure('未获用户对共识的显式确认，grill 未完成，不进入 plan 生成');
        }
        console.warn('[artifact-chain] 澄清轮超时未获回答，按保守默认继续生成 plan。');
        break;
      }

      clarificationAnswers.push(...roundAnswers);

      // 确认门控：仅当确认节点落定（confirmedAt 已写）才收口；被驳回则循环重提确认节点。
      if (awaitingConfirmation && grillState.confirmedAt !== undefined) break;
    }

    if (grillState.confirmedAt === undefined && isGrillExhausted(grillState)) {
      // 连续驳回达到上限：硬失败收口（不放行未经确认的执行副作用），但给出明确原因。
      setC(SUBSTATES_C.FAILED);
      throw new PlanningFailure(formatGrillExhaustedReason(grillState));
    }

    setC(SUBSTATES_C.SPEC_READY);
  }

  // ─── Step 3: 生成 plan（注入 constitution + 用户答案） ────────────────────
  setC(SUBSTATES_C.DRAFTING_PLAN);
  let constitutionBlock = '';
  if (input.teamWorkspaceId) {
    const constitution = getTeamConstitution({
      userId: input.userId,
      teamWorkspaceId: input.teamWorkspaceId,
    });
    if (constitution && constitution.body.trim().length > 0) {
      constitutionBlock = `\n\n<constitution>\n${constitution.body.trim()}\n</constitution>`;
    }
  }
  // 当没有 constitution 时，给 LLM 明确的占位提示，确保 plan 仍包含格式正确的"宪法对齐检查"表格
  // （PLAN_VALIDATION_RULES 要求 `## 宪法对齐检查` + `| 宪法条目 |` 表格，无论 constitution 是否存在）
  if (!constitutionBlock) {
    constitutionBlock = `\n\n<constitution>\n当前团队工作区未设置宪法。请在"宪法对齐检查"表格中填入以下占位内容：\n\n| 宪法条目 | 本计划是否符合 | 备注 |\n|----------|---------------|------|\n| 无宪法（未设置） | ✅ | 当前团队工作区未配置 constitution_md，跳过宪法对齐检查 |\n</constitution>`;
  }

  const settledAnswers = formatSettledAnswers(grillState);
  let clarificationBlock = '';
  if (settledAnswers.length > 0) {
    const lines = settledAnswers.map((line, idx) => `${idx + 1}. ${line}`).join('\n');
    clarificationBlock = `\n\n<clarifications>\n以下是用户对本轮 grill 澄清的回答，请在 plan 中按这些答案细化设计：\n${lines}\n</clarifications>`;
  } else if (allClarifications.length > 0) {
    clarificationBlock = `\n\n<clarifications>\n用户未在超时前回答 ${allClarifications.length} 个澄清问题。请使用最稳妥的默认假设（保守选择）继续生成 plan。\n</clarifications>`;
  }

  const reusedPlan =
    reusedSpec && !input.qualityFeedback
      ? loadReusableStageArtifact({
          artifactId: partialProgress.planArtifactId,
          userId: input.userId,
          validate: (content) => validatePlanOutput(content).ok,
        })
      : null;
  let planContent: string;
  let planArtifactId: string;
  if (reusedPlan) {
    planContent = reusedPlan.content;
    if (reusedPlan.sessionId !== input.sessionId) {
      planArtifactId = createArtifact({
        userId: input.userId,
        sessionId: input.sessionId,
        type: 'markdown',
        title: `plan: ${input.rewrittenIntent.slice(0, 60)}`,
        content: planContent,
        phase: 'plan',
        teamWorkspaceId: input.teamWorkspaceId,
        parentArtifactId: specArtifactId,
        roleLayer: 'pm1',
      });
      persistPartialArtifactProgress(input.handoff.id, { planArtifactId });
    } else {
      planArtifactId = reusedPlan.id;
      writeTeamArtifactWorkspaceFile({
        sessionId: input.sessionId,
        phase: 'plan',
        content: planContent,
      });
    }
    logGatewayWarn(
      `[artifact-chain] 复用上次中断的 plan 产物（artifact=${planArtifactId.slice(0, 8)}），跳过重新生成`,
    );
    setC(SUBSTATES_C.PLAN_READY);
  } else {
    const planUserMessage = `基于以下 spec 生成实施计划：\n\n${specContent}${constitutionBlock}${clarificationBlock}${projectContextBlock}`;
    planContent = await callLlmWithRetry(
      callPlanLlm,
      PLAN_SYSTEM_INSTRUCTION,
      planUserMessage,
      PLAN_VALIDATION_RULES,
      {
        signal: input.signal,
        tracker: createArtifactPlanningTracker(input, 'plan', '生成方案 Plan'),
      },
    );

    // 持久化 plan 步骤的 LLM 对话到 message_v2
    persistPm1LlmTurn({
      userId: input.userId,
      sessionId: input.sessionId,
      handoffId: input.handoff.id,
      step: 'plan',
      userMessage: planUserMessage,
      assistantContent: planContent,
    });

    planArtifactId = createArtifact({
      userId: input.userId,
      sessionId: input.sessionId,
      type: 'markdown',
      title: `plan: ${input.rewrittenIntent.slice(0, 60)}`,
      content: planContent,
      phase: 'plan',
      teamWorkspaceId: input.teamWorkspaceId,
      parentArtifactId: specArtifactId,
      roleLayer: 'pm1',
    });
    persistPartialArtifactProgress(input.handoff.id, { planArtifactId });
    setC(SUBSTATES_C.PLAN_READY);
  }

  // ─── Step 4: Constitution Check（软警告） ─────────────────────────────────
  const constitutionWarnings = parseConstitutionCheck(planContent);
  const hasConflict = constitutionWarnings.some((w) => w.status === 'conflict');
  if (hasConflict) {
    publishTeamEvent({
      type: 'artifact.constitution-conflict',
      taskId: input.handoff.id,
      sessionId: input.sessionId,
      layer: 'pm1',
      timestamp: Date.now(),
      payload: {
        warnings: constitutionWarnings.filter((w) => w.status !== 'pass'),
        planArtifactId,
      },
      userId: input.userId,
    });
  }

  // ─── Step 5: 生成 tasks ───────────────────────────────────────────────────
  setC(SUBSTATES_C.DRAFTING_TASKS);
  const taskStatusBlock = input.taskStatusSummary
    ? `\n\n---\n\n**上次任务完成状态（续接模式，请在任务清单中标注已完成项，重点规划未完成项）**：\n${input.taskStatusSummary}`
    : '';
  const declaredParallelStreams = parsePlanParallelStreams(planContent);
  const planParallelismConstraint =
    declaredParallelStreams !== null && declaredParallelStreams > 0
      ? `\n\n【并行度约束（来自 plan 复杂度评估）】plan 声明 parallel_streams=${declaredParallelStreams}；tasks 的最大同批就绪任务数必须与声明一致（声明 1–3 时精确一致；声明 4 及以上时至少 4 个），同时满足任务数对应的并行度门槛（4–8 个任务 ≥2、9–12 ≥3、13 个及以上 ≥4），不得低报或高报并行批次，也不得退化成 T001→T002→T003… 单链。`
      : '';
  const tasksUserMessage = `基于以下 plan 和 spec 生成任务清单：\n\nPlan:\n${planContent}\n\nSpec:\n${specContent}${projectContextBlock}${taskStatusBlock}${planParallelismConstraint}`;
  const tasksContent = await callLlmWithRetry(
    callPlanLlm,
    TASKS_SYSTEM_INSTRUCTION,
    tasksUserMessage,
    TASKS_VALIDATION_RULES,
    {
      signal: input.signal,
      tracker: createArtifactPlanningTracker(input, 'tasks', '拆解任务 Tasks'),
    },
  );

  // 持久化 tasks 步骤的 LLM 对话到 message_v2
  persistPm1LlmTurn({
    userId: input.userId,
    sessionId: input.sessionId,
    handoffId: input.handoff.id,
    step: 'tasks',
    userMessage: tasksUserMessage,
    assistantContent: tasksContent,
  });

  // ─── Step 5.5: PM1 自我复查——校验 spec/plan/tasks 是否能通过 PM2 的检查 ──
  // 在写入 artifact 前，用 PM2 的校验逻辑预检产物。不通过则让 LLM 修正后重新校验。
  // 这样能在 PM1 层就拦截格式问题，避免被 PM2 退回浪费一轮往返。
  //
  // 注意：spec 和 plan 的格式校验在 callLlmWithRetry 中已做了 3 轮修正，
  // 但 LLM 仍可能不通过。这里作为"最后防线"再做一次检查+修正，
  // 并更新已创建的 artifact 内容。

  // 5.5a: spec 自审
  let finalSpecContent = specContent;
  try {
    const specValidation = validateSpecOutput(finalSpecContent);
    if (!specValidation.ok) {
      console.warn(
        `[artifact-chain] PM1 自审：spec 缺少 ${specValidation.failed.join('、')}，尝试 LLM 修正`,
      );
      const specFixPrompt = [
        '⚠️ 你之前生成的 spec.md 缺少以下必填章节，PM2 管控层会拒绝并退回重新规划。',
        '请根据以下缺失项修正后重新输出完整的 spec.md：',
        '',
        `缺失项：${specValidation.failed.join('、')}`,
        '',
        '修正要求：',
        '- 如果缺少"包含成功标准"：必须添加"## 成功标准"章节，包含 SC-XXX 编号的可衡量指标',
        '- 如果缺少"包含用户故事"：必须添加"### 用户故事 N — [标题]"格式的故事',
        '- 如果缺少"包含验收场景"：每个用户故事必须有"**验收场景**"标记和"给定...当...则..."格式',
        '- 如果缺少"包含边界情况"：必须添加"### 边界情况"章节',
        '- 如果缺少"包含验收场景覆盖矩阵"：必须添加"## 验收场景覆盖矩阵"表格',
        '- 如果缺少"包含需求"：必须添加"## 需求"章节，包含 FR-XXX 编号',
        '',
        '原始 spec.md：',
        finalSpecContent,
      ].join('\n');

      const fixedSpec = await callLlmWithRetry(
        input.callLlm,
        SPEC_TEMPLATE_SYSTEM_INSTRUCTION,
        specFixPrompt,
        SPEC_VALIDATION_RULES,
        {
          signal: input.signal,
          tracker: createArtifactPlanningTracker(input, 'spec-repair', '修正规格 Spec'),
        },
      );
      const reSpecValidation = validateSpecOutput(fixedSpec);
      if (reSpecValidation.ok) {
        finalSpecContent = fixedSpec;
        // 更新已创建的 spec artifact
        sqliteRun(`UPDATE artifacts SET content = ?, updated_at = datetime('now') WHERE id = ?`, [
          fixedSpec,
          specArtifactId,
        ]);
        persistPm1LlmTurn({
          userId: input.userId,
          sessionId: input.sessionId,
          handoffId: input.handoff.id,
          step: 'spec-self-review-fix',
          userMessage: specFixPrompt,
          assistantContent: fixedSpec,
        });
      } else {
        // callLlmWithRetry 内部已做了 3 轮 LLM 修正 + 程序化兜底，但仍不通过——
        // 做最后一道直接 patch
        const patchedSpec = applyPatches(fixedSpec, SPEC_VALIDATION_RULES);
        finalSpecContent = patchedSpec;
        sqliteRun(`UPDATE artifacts SET content = ?, updated_at = datetime('now') WHERE id = ?`, [
          patchedSpec,
          specArtifactId,
        ]);
      }
    }
  } catch (specReviewErr) {
    if (input.signal?.aborted) throw specReviewErr;
    if (specReviewErr instanceof PlanningFailure) throw specReviewErr;
    logGatewayWarn(
      `[artifact-chain] PM1 spec 自审失败：${specReviewErr instanceof Error ? specReviewErr.message : String(specReviewErr)}`,
    );
  }

  // 5.5b: plan 自审
  let finalPlanContent = planContent;
  try {
    const planValidation = validatePlanOutput(finalPlanContent);
    if (!planValidation.ok) {
      console.warn(
        `[artifact-chain] PM1 自审：plan 缺少 ${planValidation.failed.join('、')}，尝试 LLM 修正`,
      );
      const planFixPrompt = [
        '⚠️ 你之前生成的 plan.md 缺少以下必填章节，PM2 管控层会拒绝并退回重新规划。',
        '请根据以下缺失项修正后重新输出完整的 plan.md：',
        '',
        `缺失项：${planValidation.failed.join('、')}`,
        '',
        '修正要求：',
        '- 如果缺少"包含技术上下文"：必须添加"## 技术上下文"章节',
        '- 如果缺少"包含宪法对齐"：必须添加"## 宪法对齐检查"表格（表头：宪法条目|本计划是否符合|备注）',
        '- 如果缺少"包含项目结构"：必须添加"## 项目结构"章节，包含 ```text 代码块',
        '- 如果缺少"包含复杂度评估"：必须添加"## 复杂度评估"章节',
        '- 如果缺少"包含风险与缓解"：必须添加"## 风险与缓解"表格（表头：风险|缓解措施）',
        '- 如果缺少"包含验收场景实施映射"：必须添加"## 验收场景实施映射"表格（表头：场景编号|实现模块/文件|分层路径|验证方式|交付证据）',
        '- 如果缺少"包含架构守卫"：必须添加"## 架构守卫"章节，列出架构约束条款',
        '- 如果缺少"包含 agentdocs 工作流章节"：必须补齐"## 任务概览 / ## 现状分析 / ## 方案设计 / ## 实施计划 / ## 验证策略 / ## 非目标"章节',
        '- 如果缺少"包含复杂度路由结论"：必须在"## 复杂度评估"中写明路由结论 (chosen_mode) 为 Direct / Lightweight / Full orchestration 之一与路由依据 (routing_rationale)',
        '',
        '原始 plan.md：',
        finalPlanContent,
      ].join('\n');

      const fixedPlan = await callLlmWithRetry(
        callPlanLlm,
        PLAN_SYSTEM_INSTRUCTION,
        planFixPrompt,
        PLAN_VALIDATION_RULES,
        {
          signal: input.signal,
          tracker: createArtifactPlanningTracker(input, 'plan-repair', '修正方案 Plan'),
        },
      );
      const rePlanValidation = validatePlanOutput(fixedPlan);
      if (rePlanValidation.ok) {
        finalPlanContent = fixedPlan;
        sqliteRun(`UPDATE artifacts SET content = ?, updated_at = datetime('now') WHERE id = ?`, [
          fixedPlan,
          planArtifactId,
        ]);
        persistPm1LlmTurn({
          userId: input.userId,
          sessionId: input.sessionId,
          handoffId: input.handoff.id,
          step: 'plan-self-review-fix',
          userMessage: planFixPrompt,
          assistantContent: fixedPlan,
        });
      } else {
        // callLlmWithRetry 内部已做了 3 轮 LLM 修正 + 程序化兜底，但仍不通过——
        // 做最后一道直接 patch
        const patchedPlan = applyPatches(fixedPlan, PLAN_VALIDATION_RULES);
        finalPlanContent = patchedPlan;
        sqliteRun(`UPDATE artifacts SET content = ?, updated_at = datetime('now') WHERE id = ?`, [
          patchedPlan,
          planArtifactId,
        ]);
      }
    }
  } catch (planReviewErr) {
    if (input.signal?.aborted) throw planReviewErr;
    if (planReviewErr instanceof PlanningFailure) throw planReviewErr;
    logGatewayWarn(
      `[artifact-chain] PM1 plan 自审失败：${planReviewErr instanceof Error ? planReviewErr.message : String(planReviewErr)}`,
    );
  }

  // 5.5c: tasks 自审
  let finalTasksContent = tasksContent;
  try {
    const { parseAllTasks, validateParsedTasks } =
      await import('../capability/dispatch-package.js');
    const { checkPlanDependencyTaskCoverage } =
      await import('../capability/planning-validation.js');
    const parsedTasks = parseAllTasks(finalTasksContent);
    const taskIssues = validateParsedTasks(parsedTasks);
    const dependencyCoverageIssue = checkPlanDependencyTaskCoverage({
      planContent: finalPlanContent,
      tasksContent: finalTasksContent,
    });
    if (dependencyCoverageIssue) taskIssues.push(dependencyCoverageIssue);

    if (taskIssues.length > 0) {
      // tasks 格式不通过——让 LLM 修正
      const fixPrompt = [
        '⚠️ 你生成的 tasks.md 存在以下格式问题，PM2 会拒绝派发。请修正后重新输出完整的 tasks.md：',
        '',
        taskIssues.map((issue, i) => `${i + 1}. ${issue}`).join('\n'),
        '',
        '修正要求：',
        '- 每个任务标题必须使用"[文件/模块路径] 动作 - 预期结果"格式',
        '- 动作必须是可执行的动词+宾语（如"新增""修复""编写"），不能只是描述性文字',
        '- 每个任务块必须包含 `**文件**`、`**验收**`、`**依赖**`、`**验证**` 字段；有前置依赖时同时写进任务行 `[DEPS:T001,T002]`，无前置依赖时写 `[DEPS:无]` 并保持 `**依赖**：无` 一致',
        '- 全局共享文件只能由单一任务负责且不得与其他任务同批执行：tsconfig / 构建配置 / 路由与模块注册表 / 包级 index 入口等交给最后的集成收口任务；[P] 并行任务的文件清单只写自己独占的业务文件；模块局部 index.ts / mod.rs 属于模块自己的文件',
        '- 如果 plan 要求新增/升级依赖：必须保留独立的 Phase 0 依赖升级任务，在文件清单列出 package.json / apps/web/package.json / pnpm-workspace.yaml / pnpm-lock.yaml / crates/server/Cargo.toml / Cargo.lock，并让后续任务用 [DEPS] 指向它（使其独立成批；不得只在备注里声称并入后续集成任务）',
        '- SURFACE 按实际领域标注：数据库/持久化/schema/迁移/索引=data；3D 渲染/场景/组件/相机/布局/主题/Canvas 纹理/前端页面=ui',
        '- 示例：[apps/web/src/pages/login.tsx] 新增登录表单组件 - 用户可输入凭据并提交',
        '',
        '原始 tasks.md：',
        finalTasksContent,
      ].join('\n');

      const fixedTasks = await callLlmWithRetry(
        callPlanLlm,
        TASKS_SYSTEM_INSTRUCTION,
        fixPrompt,
        TASKS_VALIDATION_RULES,
        {
          signal: input.signal,
          tracker: createArtifactPlanningTracker(input, 'tasks-repair', '修正任务 Tasks'),
        },
      );

      // 再次校验修正后的 tasks
      const reparsedTasks = parseAllTasks(fixedTasks);
      const reIssues = validateParsedTasks(reparsedTasks);
      const reCoverageIssue = checkPlanDependencyTaskCoverage({
        planContent: finalPlanContent,
        tasksContent: fixedTasks,
      });
      if (reIssues.length === 0 && !reCoverageIssue) {
        // 修正成功
        finalTasksContent = fixedTasks;
        persistPm1LlmTurn({
          userId: input.userId,
          sessionId: input.sessionId,
          handoffId: input.handoff.id,
          step: 'tasks-self-review-fix',
          userMessage: fixPrompt,
          assistantContent: fixedTasks,
        });
      } else {
        // 修正后仍不通过——使用修正后的版本（至少比原来好），记 warn
        console.warn(
          `[artifact-chain] PM1 自我复查：tasks 修正后仍有问题（${reIssues.join('；')}），使用修正版本继续`,
        );
        finalTasksContent = fixedTasks;
      }
    }
  } catch (reviewErr) {
    if (input.signal?.aborted) throw reviewErr;
    if (reviewErr instanceof PlanningFailure) throw reviewErr;
    // 自我复查失败不阻塞流程——PM2 会再做校验
    logGatewayWarn(
      `[artifact-chain] PM1 自我复查失败：${reviewErr instanceof Error ? reviewErr.message : String(reviewErr)}`,
    );
  }

  const finalValidation = validateTasksOutput(finalTasksContent);
  const { validateParsedTasks } = await import('../capability/dispatch-package.js');
  const { checkPlanDependencyTaskCoverage } = await import('../capability/planning-validation.js');
  const finalIssues = validateParsedTasks(parseAllTasks(finalTasksContent));
  const finalDependencyCoverageIssue = checkPlanDependencyTaskCoverage({
    planContent: finalPlanContent,
    tasksContent: finalTasksContent,
  });
  if (!finalValidation.ok || finalIssues.length > 0 || finalDependencyCoverageIssue) {
    throw new PlanningFailure(
      [
        ...finalValidation.failed,
        ...finalIssues,
        ...(finalDependencyCoverageIssue ? [finalDependencyCoverageIssue] : []),
      ].join('；'),
      'recoverable',
    );
  }

  const tasksArtifactId = createArtifact({
    userId: input.userId,
    sessionId: input.sessionId,
    type: 'markdown',
    title: `tasks: ${input.rewrittenIntent.slice(0, 60)}`,
    content: finalTasksContent,
    phase: 'tasks',
    teamWorkspaceId: input.teamWorkspaceId,
    parentArtifactId: planArtifactId,
    roleLayer: 'pm1',
  });
  setC(SUBSTATES_C.TASKS_READY);

  // ─── Step 6: 写入 handoff result ──────────────────────────────────────────
  writeHandoffResult(input.handoff.id, {
    specArtifactId,
    planArtifactId,
    tasksArtifactId,
    clarifications: allClarifications,
    clarificationAnswers,
    constitutionWarnings,
  });

  setC(SUBSTATES_C.COMPLETED);

  return {
    specArtifactId,
    planArtifactId,
    tasksArtifactId,
    clarifications: allClarifications,
    constitutionWarnings,
  };
}
