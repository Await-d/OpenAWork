import { randomUUID } from 'node:crypto';
import { MESSAGE_HARD_MAX_CHARS } from '../infra/message-limits-store.js';
import { promises as fsp } from 'node:fs';
import { join, relative } from 'node:path';
import type {
  DialogueMode,
  FileDiffContent,
  InputImageContent,
  StreamCancellationSummary,
  MessageContent,
  RunEvent,
  ToolCallObservabilityAnnotation,
  UpstreamStreamSummary,
} from '@openAwork/shared';
import { readUserInputFileMeta } from '@openAwork/shared';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import {
  COMPACTION_SETTINGS_KEY,
  readCompactionSettings,
} from '../compaction/compaction-policy.js';
import { recordRoundUsageFromUsage } from '../compaction/adaptive-compaction-signal.js';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import {
  publishSessionStateChangedEvent,
  type SessionTurnOutcomeValue,
} from '../session/session-state-events-bus.js';
import { writeAuditLog } from '../infra/audit-log.js';
import { describeError, logGatewayError, logGatewayWarn } from '../infra/gateway-logger.js';
import { isGatewayShuttingDown } from '../infra/gateway-lifecycle.js';
import { modelRequestSchema, type ModelRouteConfig } from '../provider/model-router.js';
import { WorkflowLogger, createRequestContext } from '@openAwork/logger';
import {
  appendSessionMessageV2,
  getSessionMessageByRequestId,
  listSessionMessagesV2,
} from '../message/message-v2-adapter.js';
import {
  triggerProactiveCompaction,
  triggerOverflowCompaction,
} from '../compaction/auto-compaction-trigger.js';
import { persistStreamUserMessage } from '../session/stream-session-title.js';
import { MAX_INPUT_IMAGE_URL_LENGTH } from '../message/input-image-content.js';
import { validateInlineInputImages } from '../message/input-image-resolver.js';
import {
  restoreConsumedSteeringMessage,
  takeComposerQueueSteeringMessage,
  type ComposerQueueSteeringMessage,
} from '../session/composer-queue-steering.js';
import {
  buildCodeIntelToolGuidance,
  ORCHESTRATOR_AGENT_IDS,
  type SyntheticRequestContext,
} from './stream-system-prompts.js';
import { buildToolDisciplineSections } from '../prompt/tool-sections.js';
import { calculateTokenUsageCost, resolveSessionPermissionMode } from '@openAwork/agent-core';
import {
  flushSessionRunEventQueue,
  hasPersistedRunEvent,
  queueSessionRunEvent,
  subscribeSessionRunEvents,
} from '../session/session-run-events.js';
import { buildSingleToolPartialOutputWriter } from './single-tool-live-output.js';
import {
  collectFileDiffsFromToolOutput,
  mergeFileDiffs,
  traceFileDiffs,
} from '../tools/modified-files-summary.js';
import { persistSessionFileDiffs } from '../session/session-file-diff-store.js';
import {
  createRunAcceptedEvent,
  createRunEventMeta,
  createStreamErrorChunk,
} from './stream-sse-encoder.js';
import { buildToolResultContent, buildToolResultRunEvent } from '../tools/tool-result-contract.js';
import {
  createDefaultSandbox,
  isPermissionSafeSiblingTool,
  recordBlockedToolCallsForPendingRequest,
} from '../tools/tool-sandbox.js';
import type { SandboxExecutionContext } from '../tools/tool-sandbox.js';
import { cancelDescendantSessionStreams } from '../session/cancel-descendant-streams.js';
import { buildGatewayToolDefinitions } from '../tools/tool-definitions.js';
import { isBotSessionMetadata } from '../tools/bot-tools.js';
import { filterPluginControlledToolsForUser } from '../plugin/builtin-groups.js';
import type { EffectiveSkill } from '../skill/skill-selection.js';
import { loadDynamicToolsForWorkspace } from '../tools/dynamic-tool-loader.js';
import { buildStreamUsageChunk } from './stream-usage-event.js';
import { isEnabledToolName, normalizeToolNameForEnablement } from './tool-name-compat.js';
import {
  buildErrorContent,
  clearStaleReplayRequestArtifacts,
  parseToolInput,
  replayPersistedAssistantResponse,
} from './stream-replay.js';
export { replayPersistedAssistantResponse } from './stream-replay.js';
import {
  hasTeamDefinition,
  isTeamRoleLayer,
  resolveStreamModelRoute as resolveModelRouteForSession,
} from './stream-model-route.js';
import {
  assembleStreamPromptContext,
  type AssembledStreamPromptContext,
} from './stream-prompt-assembly.js';
import { assembleStreamToolSurface, resolveRoundSkillContext } from './stream-round-context.js';
import {
  parseSessionProviderSelection,
  parseStoredJson,
  loadSessionContext,
} from './stream-auth.js';
import type { SessionStreamContext } from './stream-auth.js';
export { loadSessionContext, loadSessionUser } from './stream-auth.js';
export type { SessionStreamContext } from './stream-auth.js';
import { TeamModelBindingUnavailableError } from './stream-error-handler.js';
export { TeamModelBindingUnavailableError } from './stream-error-handler.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import { validateWorkspacePath } from '../workspace/workspace-paths.js';
import { resolveUnboundSessionWorkspaceFallback } from '../workspace/workspace-safety.js';
import {
  resolveSessionWorkspacePath,
  resolveSessionWorkspaceResolution,
} from '../session/session-workspace-resolution.js';
import { resolveFrozenWorkspaceContext } from '../session/workspace-context-snapshot.js';
import { resolveFrozenTeamInstructionStack } from '../session/team-instruction-snapshot.js';
import {
  resolveSessionRuntimePolicy,
  isSourceManagedSessionMetadata,
} from '../session/session-runtime-policy.js';
import { resolveCanonicalName } from '../claude-code/claude-code-tool-surface.js';
import {
  clearInFlightStreamRequest,
  clearRuntimeExecutionHandle,
  getAnyInFlightStreamRequestForSession,
  readPendingCancelReason,
  registerRuntimeExecutionHandle,
  reserveInFlightStreamRequest,
} from './stream-cancellation.js';
import { listSessionTodos } from '../tools/todo-tools.js';
import { isGatewayInternalRequestKey } from '../handoff/store/handoff-store.js';
import { classifyDiscussionModeByAi } from '../handoff/capability/discussion-intent.js';
import { discardPendingControlSignals } from '../handoff/store/inbound-store.js';
import {
  acquireSessionRunSlot,
  readSessionRunConcurrencySnapshot,
  type SessionRunSlotLease,
} from '../session/session-run-concurrency.js';
import {
  resolveSessionRunConcurrencyLimitForUser,
  resolveTeamRunConcurrencyLimitForUser,
} from '../session/session-run-concurrency-limit.js';
import { resolveSessionRunPriority } from '../session/session-run-priority.js';
import { noteManualSessionInteraction } from '../task/task-wake-budget.js';
import {
  clearSessionStoppedByUser,
  markSessionStoppedByUser,
  shouldClearStopOnRequest,
} from '../session/session-stop-state.js';
import {
  noteManualSessionInteractionForComposerQueue,
  scheduleComposerQueueAutoRun,
} from '../session/composer-queue-auto-run.js';
// 用户级 hooks 的会话事件（`Stop` 等）。全部 fire-and-forget——它们是记录性事件，
// 跑几分钟的验证脚本不该拖住回合响应返回。判据与取舍见 `hooks/lifecycle-hooks.ts`。
import { dispatchStopHook, dispatchUserPromptSubmitHook } from '../hooks/lifecycle-hooks.js';
import { completeConsumedBackgroundJobs } from '../task/task-job.js';
import {
  detectRecoveryErrorType,
  recoverToolResultMissing,
  recoverThinkingDisabledViolation,
  recoverThinkingBlockOrder,
  type RecoveryResult,
} from '../session/session-recovery.js';
import { waitForSessionRecoveryRetry } from '../session/session-retry-policy.js';
import { detectDelegateTaskError, buildRetryGuidance } from '../task/delegate-task-retry.js';
import {
  persistSessionRouteSelection,
  resolveEffectiveThinkingSelection,
  withUserDefaultThinkingFallback,
} from '../session/session-route-selection.js';
import { resolveUserDefaultThinkingForChat } from '../user/user-thinking-defaults.js';
import { detectEmptyTaskResponse } from '../task/empty-task-response-detector.js';
import {
  authorizeBotAsk,
  bindBotToSession,
  listBots,
  logBotAudit,
  type BotRecord,
} from '../bot/bot-store.js';
import { parseBotMentions } from '../bot/bot-mention.js';

import { appendTaskResumeInfo } from '../task/task-resume-info.js';
import { checkAiComments } from '../tools/comment-checker.js';
import {
  checkNonInteractiveBash,
  buildBannedCommandWarning,
} from '../workspace/non-interactive-env.js';
import {
  checkAtlasGuard,
  buildAtlasPostProcessReminder,
  SINGLE_TASK_DIRECTIVE,
} from '../session/atlas-guard.js';
import { checkRalphLoopContinuation } from '../session/ralph-loop.js';
import {
  checkPrometheusToolGuard,
  PLANNING_CONSULT_WARNING,
  PROMETHEUS_WORKFLOW_REMINDER,
} from '../app/prometheus-md-only.js';
import {
  shouldInjectNotepadDirective,
  NOTEPAD_DIRECTIVE,
} from '../session/sisyphus-junior-notepad.js';
import { runModelRound, MAX_CONTINUATION_ROUNDS } from './stream-model-round.js';
import { resolveStreamFailureMessages } from './stream-failure-messages.js';

// 错误消息映射表以 `stream-error-handler.ts` 为唯一真相源：此前此处另存一份逐字相同的副本，
// 改一处漏一处。改为从叶子模块导入并原样 re-export，保持对外导出形状与取值完全不变。
export { STREAM_ERROR_MESSAGES } from './stream-error-handler.js';
import { STREAM_ERROR_MESSAGES } from './stream-error-handler.js';
import { dispatchChatMessage } from '../runtime/plugin-host.js';
import {
  clearSessionRuntimeThread,
  SESSION_RUNTIME_THREAD_HEARTBEAT_MS,
  touchRunningSessionActivity,
  touchSessionRuntimeThread,
  upsertSessionRuntimeThread,
} from '../session/session-runtime-thread-store.js';
import {
  hasPendingSessionInteraction,
  markSessionTurnOutcome,
  resolveSessionInteractionStateUpdate,
} from '../session/session-runtime-state.js';
import { persistMonthlyUsageRecord } from '../session/usage-records-store.js';
import {
  DEFAULT_UPSTREAM_RETRY_MAX_RETRIES,
  readUpstreamRetrySettings,
  UPSTREAM_RETRY_MAX_RETRIES_KEY,
  UPSTREAM_RETRY_SETTINGS_KEY,
  upstreamRetryMaxRetriesSchema,
} from '../provider/upstream-retry-policy.js';
import {
  autoExtractMemoriesForRequest,
  buildMemoryBlockForSession,
} from '../memory/memory-runtime.js';
import {
  peekDoomLoop,
  recordDoomLoopEntry,
  resetDoomLoopHistory,
} from '../session/doom-loop-detector.js';
import { buildTeamInstructionStack } from '../team/team-instruction-stack.js';
import {
  appendTeamDynamicInstructionBlocks,
  resolveTeamSessionRoleLayer,
} from '../handoff/capability/apply-team-layer-tools.js';
import { isTerminalBuiltinInstruction } from '../handoff/capability/builtin-instructions.js';
import {
  buildTeamResumeSystemPrompt,
  buildTeamUserFacingStatusPrompt,
  resolveTeamRootSessionId,
} from '../team/team-resume-context.js';
import {
  checkTeamControlSignals,
  isTeamControlledRoleLayer,
} from '../handoff/runner/team-stream-control.js';
import { toStreamStopReason } from './stream-types.js';
import type { HandleStreamResult } from './stream-types.js';
import { takeoverInFlightStream } from './stream-takeover.js';

type PersistedSessionStateStatus = 'idle' | 'running' | 'paused';

/**
 * 写入会话运行态（**唯一**入口，25+ 个调用点都走这里）。
 *
 * 写入后按「状态是否真的变化」广播 `session.state.changed`：客户端据此在 1 秒内
 * 刷新侧栏状态，不必等 15s 的兜底轮询。
 *
 * 为什么必须新增这条推送：待发队列 auto-run、定时任务、渠道消息、子代理唤醒
 * **都在网关侧起轮**，客户端没有任何别的渠道能知道「这个会话又开始跑了」——
 * 修好客户端本地覆盖（`pruneStaleRunStateOverrides`）只保证它最终会自愈，
 * 感知延迟仍然是一整拍轮询。
 *
 * **必须去重**：本函数每轮被调用多次（起流 / 每个工具边界 / 收尾 / 审批暂停），
 * 无条件下发会把通道刷成噪声。读旧值走 `sessions` 主键（微秒级），比多一次
 * 主键查询更划算。
 *
 * **广播必须带上 `last_turn_status`**：客户端列表的失败标识判据是
 * 「`state_status === 'idle'` 且 `last_turn_status === 'error'`」。只推状态时，
 * 用户重试一轮成功后收尾回落 `idle` 的那一刻，客户端本地那份 `last_turn_status`
 * 仍是上一次的 `error`，红点会**闪回来**，直到下一拍 `GET /sessions`（15s 级）
 * 才纠正。两列在同一个 SELECT 里读，不增加任何往返。
 *
 * 因此**调用方必须先写 outcome、再调本函数**（见 `markSessionTurnOutcome` 的
 * 顺序约束）——否则这里读到的是上一拍的旧值。
 */
export function setPersistedSessionStateStatus(input: {
  sessionId: string;
  status: PersistedSessionStateStatus;
  userId: string;
}): void {
  const previous = sqliteGet<{ last_turn_status: string | null; state_status: string | null }>(
    'SELECT state_status, last_turn_status FROM sessions WHERE id = ? AND user_id = ?',
    [input.sessionId, input.userId],
  );

  sqliteRun(
    "UPDATE sessions SET state_status = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [input.status, input.sessionId, input.userId],
  );

  // 会话不存在（凭据不符 / 已删除）时不广播：UPDATE 本来也没生效。
  if (!previous || previous.state_status === input.status) {
    return;
  }

  publishSessionStateChangedEvent({
    lastTurnStatus: normalizeTurnOutcomeValue(previous.last_turn_status),
    sessionId: input.sessionId,
    stateStatus: input.status,
    timestamp: Date.now(),
    type: 'session.state.changed',
    userId: input.userId,
  });
}

/**
 * `last_turn_status` 是 TEXT 列，类型层面只能是 `string`。认不出的值（未来新增的
 * 终态、或历史脏数据）一律按「无终态结果」下发，而不是把未知值塞进帧里——
 * 客户端只认识 `completed` / `cancelled` / `error` 三档，多一个值只会让判据失效。
 */
function normalizeTurnOutcomeValue(
  value: string | null | undefined,
): SessionTurnOutcomeValue | null {
  if (value === 'completed' || value === 'cancelled' || value === 'error') {
    return value;
  }
  return null;
}

export async function buildWorkspaceContext(
  metadataJson: string,
  options?: { sessionId?: string; userId?: string },
): Promise<string | null> {
  let wd: string | null = null;
  try {
    const meta = JSON.parse(metadataJson) as Record<string, unknown>;
    wd = typeof meta['workingDirectory'] === 'string' ? meta['workingDirectory'] : null;
  } catch {
    // metadata 解析失败时仍尝试递归解析
  }

  // 如果当前 session metadata 中没有 workingDirectory，但提供了 sessionId/userId，
  // 则递归向上查找父 session 链上的 workingDirectory（team session 场景）。
  if (!wd && options?.sessionId && options?.userId) {
    wd = resolveSessionWorkspacePath({
      metadataJson,
      sessionId: options.sessionId,
      userId: options.userId,
    });
  }

  if (!wd) return null;

  const safeWorkingDirectory = validateWorkspacePath(wd);
  if (!safeWorkingDirectory) return null;

  try {
    const entries = await fsp.readdir(safeWorkingDirectory, { withFileTypes: true });
    const IGNORED = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__', '.DS_Store']);
    // Sort entries by name for deterministic output. `fsp.readdir` does
    // not guarantee a stable order across calls (filesystem-dependent),
    // and any reshuffle invalidates the workspace context byte prefix —
    // which is the very first segment of the stable system message that
    // upstream prompt-caching keys on. Mirrors opencode `directoryListing`
    // which also sorts before rendering. Directories first, then files,
    // each alphabetically — this gives a tree-like grouping that is
    // both human-readable and prompt-cache-stable across rounds.
    const sortedEntries = entries.slice().sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1;
      const bDir = b.isDirectory() ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.name.localeCompare(b.name);
    });
    const lines: string[] = [];
    for (const e of sortedEntries.slice(0, 100)) {
      if (IGNORED.has(e.name)) continue;
      lines.push((e.isDirectory() ? '📁 ' : '📄 ') + e.name);
    }
    const fileTree = limitWorkspaceListing(lines, MAX_WORKSPACE_LISTING_CHARS);

    // Inject bounded project rules and agent instructions; README stays on demand.
    const contextSections: string[] = [];

    // 1. Rule files (.cursor/rules, .github/instructions, .claude/rules, .github/copilot-instructions.md)
    const contextBudget: WorkspacePathIndexBudget = {
      remainingChars: MAX_WORKSPACE_PATH_INDEX_CHARS,
      remainingFiles: MAX_WORKSPACE_CONTEXT_FILES,
      omittedPaths: [],
      omittedCount: 0,
    };
    const agentsFiles = await collectAgentsFiles(safeWorkingDirectory, contextBudget);
    const ruleFiles = await collectRuleFiles(safeWorkingDirectory, contextBudget);
    if (ruleFiles.length > 0) {
      contextSections.push(
        '<project_rules mode="path-index">项目规则文件路径索引。仅在当前任务需要时用工具读取对应文件；未读取前不得假设其内容：',
      );
      for (const rule of ruleFiles) {
        contextSections.push(`- ${escapeWorkspaceContextAttribute(rule)}`);
      }
      contextSections.push('</project_rules>');
    }

    // 2. AGENTS.md files (oh-my-opencode directoryAgentsInjector pattern)
    if (agentsFiles.length > 0) {
      contextSections.push(
        '<directory_agents mode="path-index">项目指令文件路径索引。仅在当前任务需要时用工具读取对应文件；路径本身不是规则内容：',
      );
      for (const entry of agentsFiles) {
        contextSections.push(`- ${escapeWorkspaceContextAttribute(entry)}`);
      }
      contextSections.push('</directory_agents>');
    }
    if (contextBudget.omittedCount > 0) {
      contextSections.push(
        formatOmittedWorkspaceContext(contextBudget.omittedPaths, contextBudget.omittedCount),
      );
    }

    // README is discoverable on demand; do not spend the initial prompt budget on general documentation.
    if (await hasRootReadme(safeWorkingDirectory)) {
      contextSections.push(
        '<project_readme>README.md 可按需读取；当前上下文未注入其全文。</project_readme>',
      );
    }

    const contextBlock = contextSections.length > 0 ? '\n' + contextSections.join('\n\n') : '';

    return `<workspace path="${safeWorkingDirectory}">\n<file_tree>\n${fileTree}\n</file_tree>${contextBlock}\n</workspace>`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Project rule file collection (oh-my-opencode rulesInjector pattern)
// ---------------------------------------------------------------------------

// The initial prompt includes paths rather than project-rule bodies. Cap the
// path index and entry count to keep large workspaces predictable.
const MAX_WORKSPACE_PATH_INDEX_CHARS = 8_000;
const MAX_WORKSPACE_LISTING_CHARS = 8_000;
const MAX_WORKSPACE_CONTEXT_FILES = 32;
const MAX_OMITTED_CONTEXT_PATHS = 12;

interface WorkspacePathIndexBudget {
  remainingChars: number;
  remainingFiles: number;
  omittedPaths: string[];
  omittedCount: number;
}

function limitWorkspaceListing(lines: string[], budgetChars: number): string {
  const selected: string[] = [];
  let usedChars = 0;
  for (const line of lines) {
    if (usedChars + line.length + 1 > budgetChars) break;
    selected.push(line);
    usedChars += line.length + 1;
  }
  if (selected.length < lines.length) selected.push('…（目录列表因上下文预算省略其余项目）');
  return selected.join('\n');
}

function formatOmittedWorkspaceContext(paths: string[], omittedCount: number): string {
  const shown = paths
    .slice(0, MAX_OMITTED_CONTEXT_PATHS)
    .map((path) => escapeWorkspaceContextAttribute(path.slice(-160)));
  const remaining = omittedCount - shown.length;
  const suffix = remaining > 0 ? `，另有 ${remaining} 个文件未列出` : '';
  return `<workspace_context_omitted reason="path_index_budget">路径索引预算不足，省略至少 ${omittedCount} 个文件：${shown.join(', ')}${suffix}</workspace_context_omitted>`;
}

function escapeWorkspaceContextAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const RULE_EXTENSIONS = ['.md', '.mdc'];
const PROJECT_RULE_SUBDIRS: [string, string][] = [
  ['.cursor', 'rules'],
  ['.github', 'instructions'],
  ['.claude', 'rules'],
];
const PROJECT_RULE_FILES = ['.github/copilot-instructions.md'];

async function collectRuleFiles(
  workspaceRoot: string,
  budget: WorkspacePathIndexBudget,
): Promise<string[]> {
  const results: string[] = [];
  const seen = new Set<string>();

  // Scan rule subdirectories
  for (const [parent, subdir] of PROJECT_RULE_SUBDIRS) {
    const ruleDir = join(workspaceRoot, parent, subdir);
    await collectRuleFilesRecursive(ruleDir, workspaceRoot, seen, results, budget);
    if (budget.remainingFiles <= 0 || budget.remainingChars <= 0) break;
  }

  // Scan single-file rules at project root
  for (const ruleFile of PROJECT_RULE_FILES) {
    if (budget.remainingFiles <= 0 || budget.remainingChars <= 0) break;
    const filePath = join(workspaceRoot, ruleFile);
    const relativePath = relative(workspaceRoot, filePath);
    if ((await isRegularFile(filePath)) && !seen.has(relativePath)) {
      seen.add(relativePath);
      addWorkspacePathToIndex(join(workspaceRoot, relativePath), results, budget);
    }
  }

  return results;
}

async function collectRuleFilesRecursive(
  dir: string,
  workspaceRoot: string,
  seen: Set<string>,
  results: string[],
  budget: WorkspacePathIndexBudget,
): Promise<void> {
  if (budget.remainingFiles <= 0 || budget.remainingChars <= 0) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  // Sort by name for deterministic recursion order. Same rationale as
  // `buildWorkspaceContext`: rule files are concatenated into the stable
  // system prompt, and any reshuffle invalidates the upstream prompt-cache
  // prefix (Anthropic / OpenAI). Recurse directories before files so the
  // resulting <project_rules> block has a depth-first stable ordering.
  const sortedEntries = entries.slice().sort((a, b) => {
    const aDir = a.isDirectory() ? 0 : 1;
    const bDir = b.isDirectory() ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name);
  });

  for (const [index, entry] of sortedEntries.entries()) {
    if (budget.remainingFiles <= 0 || budget.remainingChars <= 0) {
      noteOmittedWorkspacePaths(
        sortedEntries.slice(index).map((remaining) => join(dir, remaining.name)),
        budget,
      );
      return;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectRuleFilesRecursive(fullPath, workspaceRoot, seen, results, budget);
    } else if (entry.isFile() && RULE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      const relativePath = relative(workspaceRoot, fullPath);
      if (seen.has(relativePath)) continue;
      seen.add(relativePath);
      addWorkspacePathToIndex(fullPath, results, budget);
    }
  }
}

// ---------------------------------------------------------------------------
// AGENTS.md collection (oh-my-opencode directoryAgentsInjector pattern)
// ---------------------------------------------------------------------------

const AGENTS_FILE_NAMES = ['AGENTS.md', 'CRUSH.md', 'CLAUDE.md', 'GEMINI.md'];

async function collectAgentsFiles(
  workspaceRoot: string,
  budget: WorkspacePathIndexBudget,
): Promise<string[]> {
  const results: string[] = [];
  for (const fileName of AGENTS_FILE_NAMES) {
    const filePath = join(workspaceRoot, fileName);
    if (!(await isRegularFile(filePath))) continue;
    if (budget.remainingFiles <= 0 || budget.remainingChars <= 0) {
      noteOmittedWorkspacePaths([filePath], budget);
      continue;
    }
    addWorkspacePathToIndex(filePath, results, budget);
  }
  return results;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await fsp.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function addWorkspacePathToIndex(
  filePath: string,
  results: string[],
  budget: WorkspacePathIndexBudget,
): void {
  const cost = filePath.length + 4;
  if (budget.remainingFiles <= 0 || cost > budget.remainingChars) {
    noteOmittedWorkspacePaths([filePath], budget);
    return;
  }
  results.push(filePath);
  budget.remainingFiles -= 1;
  budget.remainingChars -= cost;
}

function noteOmittedWorkspacePaths(paths: string[], budget: WorkspacePathIndexBudget): void {
  budget.omittedCount += paths.length;
  for (const path of paths) {
    if (budget.omittedPaths.length >= MAX_OMITTED_CONTEXT_PATHS) break;
    budget.omittedPaths.push(path);
  }
}

// ---------------------------------------------------------------------------
// Root README.md (oh-my-opencode directoryReadmeInjector pattern)
// ---------------------------------------------------------------------------

async function hasRootReadme(workspaceRoot: string): Promise<boolean> {
  for (const name of ['README.md', 'README.MD', 'readme.md']) {
    try {
      const stat = await fsp.stat(join(workspaceRoot, name));
      if (stat.isFile()) return true;
    } catch {
      // Try the next supported case variant.
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export function isWebSearchEnabled(metadataJson: string): boolean {
  try {
    const meta = JSON.parse(metadataJson) as Record<string, unknown>;
    if (meta['webSearchEnabled'] === true) {
      return true;
    }

    const channel = meta['channel'];
    if (typeof channel === 'object' && channel !== null) {
      const tools = (channel as Record<string, unknown>)['tools'];
      if (typeof tools === 'object' && tools !== null) {
        return (tools as Record<string, unknown>)['web_search'] === true;
      }
    }

    return meta['webSearchEnabled'] === true;
  } catch {
    return false;
  }
}

const reasoningEffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

// 新版 thinking 参数 schema — 对齐参考实现
const thinkingConfigSchema = z.union([
  z.object({ type: z.literal('adaptive') }),
  z.object({
    type: z.literal('enabled'),
    budgetTokens: z.number().int().min(0).max(100000),
  }),
  z.object({ type: z.literal('disabled') }),
]);

/**
 * 外部入口（WS / SSE）单张内联图片 `imageUrl` 的字符上限。
 *
 * 与前端 `apps/web/src/hooks/gateway/sanitize-input-image-parts.ts` 的
 * `MAX_GATEWAY_IMAGE_URL_CHARS` 保持一致：超限图片由客户端剥离 / 重传为会话
 * 产物（`artifactId`），避免把 MB 级 base64 塞进 WS 帧（见
 * `infra/ws-payload-limit.ts`）。
 */
const EXTERNAL_INPUT_IMAGE_URL_MAX_CHARS = 500_000;

function createInputImagePartSchema(maxImageUrlChars: number) {
  return z
    .object({
      type: z.literal('input_image'),
      artifactId: z.string().trim().min(1).max(200).optional(),
      detail: z.enum(['auto', 'high', 'low', 'original']).optional(),
      fileId: z.string().trim().min(1).max(200).optional(),
      fileName: z.string().trim().min(1).max(255).optional(),
      imageUrl: z.string().trim().min(1).max(maxImageUrlChars).optional(),
      mimeType: z.string().trim().min(1).max(255).optional(),
    })
    .superRefine((value, context) => {
      if (!value.artifactId && !value.fileId && !value.imageUrl) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: STREAM_ERROR_MESSAGES.inputImageMissingSource,
          path: ['artifactId'],
        });
      }
    });
}

function createInputPartsSchema<T extends z.ZodTypeAny>(partSchema: T) {
  return z
    .preprocess((value) => {
      if (typeof value === 'string' && value.trim().length > 0) {
        try {
          return JSON.parse(value) as unknown;
        } catch {
          return value;
        }
      }
      return value;
    }, z.array(partSchema))
    .optional();
}

/**
 * 内部请求的 `input_image` 上限与持久化层 `inputImageContentSchema` 同口径
 * （`MAX_INPUT_IMAGE_URL_LENGTH`）。
 *
 * 渠道入站图片（Telegram / Slack / WhatsApp 等 4–5 MB 上限）在 `auto-reply.ts`
 * 的 `buildInputImageParts` 里转成 base64 data URL，长度轻松超过 500_000；
 * `runSessionInBackground` 走的正是这份内部 schema。若沿用外部入口的 500_000
 * 上限，用户往渠道发图会直接以 Zod `too_big`（path: `inputParts.0.imageUrl`）失败。
 */
const inputImagePartSchema = createInputImagePartSchema(MAX_INPUT_IMAGE_URL_LENGTH);
const externalInputImagePartSchema = createInputImagePartSchema(EXTERNAL_INPUT_IMAGE_URL_MAX_CHARS);

export const streamRequestSchema = modelRequestSchema.omit({ model: true }).extend({
  // `maxTokens` 继承自 `modelRequestSchema`：可选、无默认值。
  // 未显式指定时不下发 `max_tokens`（见 `provider/model-router.ts` 的注释）。
  agentId: z.string().trim().min(1).max(120).optional(),
  // @bot 显式提及（前端选择 Bot 候选时随请求携带；与文本 @name 解析结果合并去重）。
  mentionBotIds: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  displayMessage: z.string().min(1).max(MESSAGE_HARD_MAX_CHARS).optional(),
  dialogueMode: z.enum(['clarify', 'coding', 'programmer']).optional(),
  inputParts: createInputPartsSchema(inputImagePartSchema),
  message: z.string().max(MESSAGE_HARD_MAX_CHARS),
  model: z.string().min(1).max(200).optional(),
  providerId: z.string().min(1).max(200).optional(),
  clientRequestId: z.string().min(1).max(128),
  afterSeq: z.coerce.number().int().min(0).default(0),
  teamTaskThreadId: z.string().trim().min(1).max(128).optional(),
  // 新版 thinking 参数（对齐参考实现）
  thinking: z
    .preprocess((value) => {
      if (typeof value === 'string' && value.trim().length > 0) {
        try {
          return JSON.parse(value) as unknown;
        } catch {
          return value;
        }
      }
      return value;
    }, thinkingConfigSchema)
    .optional(),
  // 旧版参数（向后兼容）
  thinkingEnabled: z
    .preprocess((value) => {
      if (typeof value === 'boolean') return value;
      if (value === '1' || value === 'true') return true;
      if (value === '0' || value === 'false') return false;
      return value;
    }, z.boolean())
    .optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  webSearchEnabled: z
    .preprocess((value) => {
      if (typeof value === 'boolean') return value;
      if (value === '1' || value === 'true') return true;
      if (value === '0' || value === 'false') return false;
      return value;
    }, z.boolean())
    .optional(),
  upstreamRetryMaxRetries: z
    .preprocess((value) => {
      if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : value;
      }

      return value;
    }, upstreamRetryMaxRetriesSchema)
    .optional(),
  // 会话级权限档位（权限阶梯）：请求级覆盖，仅用于系统提示词投影（见 resolveStreamInteractionModes）。
  // 工具审批的强制执行读取会话 metadata（tool-sandbox.ensurePermissionForTool），
  // 因此请求级发送 'auto-edit'（乃至 'yolo'）不会自动放行任何工具。
  permissionMode: z.enum(['ask', 'auto-edit', 'yolo']).optional(),
  yoloMode: z
    .preprocess((value) => {
      if (typeof value === 'boolean') return value;
      if (value === '1' || value === 'true') return true;
      if (value === '0' || value === 'false') return false;
      return value;
    }, z.boolean())
    .optional(),
});

/**
 * 外部入口校验。
 *
 * 不再按当前消息字符上限（`maxChars`）拒绝输入：超过上限的正文会在落库时
 * 由 `user-input-file-offload` 自动转成工作区文件索引（模型只看到索引）。
 * 只有硬上限（`MESSAGE_HARD_MAX_CHARS`）仍在这里拦截——它同时是请求体与
 * 落库体积的最后边界。
 *
 * `inputParts` 沿用外部 500_000 字符的内联图片上限：超限图片由客户端剥离 /
 * 重传为会话产物（`artifactId`）；内部路径（渠道 / 团队入站 / 后台续跑）走
 * `streamRequestSchema` 的 `MAX_INPUT_IMAGE_URL_LENGTH` 上限。
 */
const externalStreamRequestSchema = streamRequestSchema.extend({
  inputParts: createInputPartsSchema(externalInputImagePartSchema),
});

export function createExternalStreamRequestSchema() {
  return externalStreamRequestSchema;
}

export const stopStreamSchema = z.object({
  clientRequestId: z.string().min(1).max(128),
});

export type StreamRequest = z.infer<typeof streamRequestSchema>;

export function resolveStreamModelRoute(
  input: Omit<Parameters<typeof resolveModelRouteForSession>[0], 'requestData'> & {
    requestData: StreamRequest;
  },
) {
  return resolveModelRouteForSession(input);
}

export function buildStreamUserContent(input: {
  inputParts?: InputImageContent[];
  message: string;
}): MessageContent[] {
  return [
    ...(input.message.trim().length > 0
      ? [{ type: 'text', text: input.message } satisfies MessageContent]
      : []),
    ...((input.inputParts ?? []).map((part) => ({
      type: 'input_image' as const,
      ...(part.artifactId ? { artifactId: part.artifactId } : {}),
      ...(part.detail ? { detail: part.detail } : {}),
      ...(part.fileId ? { fileId: part.fileId } : {}),
      ...(part.fileName ? { fileName: part.fileName } : {}),
      ...(part.filePath ? { filePath: part.filePath } : {}),
      ...(part.imageUrl ? { imageUrl: part.imageUrl } : {}),
      ...(part.mimeType ? { mimeType: part.mimeType } : {}),
    })) as InputImageContent[]),
  ];
}

/**
 * 在当前工具调用边界插入一条「立刻发送」的待发消息。
 *
 * 调用点唯一：回合循环里 `executeToolCalls` 返回之后、`hasPendingPermission` 判定之前。
 * 此刻本轮的 `tool_result` 已全部落库、下一轮 `runModelRound` 尚未读取历史，因此落一条
 * user 消息既不会破坏 `tool_use ↔ tool_result` 配对，又能在同一回合内被模型看到。
 * 取舍与不变量见 `session/composer-queue-steering.ts` 的文件头。
 *
 * 三段各自的失败处理刻意不同：
 * - **取条目失败**（判定阶段的 SQLite 异常）→ 跳过本次，绝不回填：什么都没出队。
 * - **落库失败** → 回填条目（保留 `steering` 意图），否则这条消息会凭空消失。
 * - **广播失败** → 只记日志：消息已经在历史里，客户端下一次快照就能看到；把它回填会
 *   变成「历史里已有、队列里还有」的重复。
 */
export function applyComposerQueueSteeringInsertion(input: {
  eventSequence: { value: number };
  route: ModelRouteConfig;
  runId: string;
  sessionId: string;
  userId: string;
  writeChunk: (chunk: RunEvent) => void;
  /**
   * 本回合已解析的合成上下文（`<system-reminder>` 段），与回合开始时的用户消息**同源**。
   *
   * 缺了它，插入的这条消息在写库时没有 envelope，而
   * `injectSyntheticRequestContextUnified` 会在后续轮次把 envelope 补在**内存**里；
   * 下一轮用户再发言时它不再是最后一条 user 消息，内存里那段前缀又消失——
   * 该消息之后的 prompt-cache 前缀随之反复失效。
   */
  syntheticContext: Pick<
    SyntheticRequestContext,
    'injectedPrompt' | 'memoryBlock' | 'companionPrompt'
  >;
}): void {
  let message: ComposerQueueSteeringMessage | null;
  try {
    message = takeComposerQueueSteeringMessage({
      sessionId: input.sessionId,
      userId: input.userId,
    });
  } catch (error) {
    logGatewayWarn('待发队列立刻发送：取条目失败，本次跳过', {
      sessionId: input.sessionId,
      ...describeError(error),
    });
    return;
  }
  if (!message) {
    return;
  }
  const consumed = message;

  let messageId: string;
  try {
    messageId = persistStreamUserMessage({
      clientRequestId: consumed.itemId,
      content: buildStreamUserContent({
        inputParts: consumed.inputParts,
        message: consumed.text,
      }),
      message: consumed.text,
      route: input.route,
      sessionId: input.sessionId,
      userId: input.userId,
      syntheticContext: input.syntheticContext,
    });
  } catch (error) {
    restoreConsumedSteeringMessage(consumed, {
      sessionId: input.sessionId,
      userId: input.userId,
    });
    logGatewayWarn('待发队列立刻发送：落库失败，已回填队列', {
      itemId: consumed.itemId,
      sessionId: input.sessionId,
      ...describeError(error),
    });
    return;
  }

  try {
    input.writeChunk({
      type: 'user_message',
      messageId,
      queueItemId: consumed.itemId,
      text: consumed.text,
      ...createRunEventMeta(input.runId, input.eventSequence),
    });
  } catch (error) {
    logGatewayWarn('待发队列立刻发送：广播插入事件失败（消息已落库）', {
      itemId: consumed.itemId,
      messageId,
      sessionId: input.sessionId,
      ...describeError(error),
    });
  }
}

export function resolveStreamRequestUpstreamRetry(input: {
  metadataJson: string;
  requestData: StreamRequest;
  userId: string;
}): StreamRequest {
  const requestRetry = input.requestData.upstreamRetryMaxRetries;
  if (requestRetry !== undefined) {
    return input.requestData;
  }

  const metadata = parseSessionMetadataJson(input.metadataJson);
  const metadataRetry = metadata[UPSTREAM_RETRY_MAX_RETRIES_KEY];
  if (typeof metadataRetry === 'number') {
    return {
      ...input.requestData,
      upstreamRetryMaxRetries: metadataRetry,
    };
  }

  const row = sqliteGet<{ value: string }>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`,
    [input.userId, UPSTREAM_RETRY_SETTINGS_KEY],
  );
  const settings = readUpstreamRetrySettings(parseStoredJson(row?.value));

  return {
    ...input.requestData,
    upstreamRetryMaxRetries: settings.maxRetries ?? DEFAULT_UPSTREAM_RETRY_MAX_RETRIES,
  };
}

export interface BlockedToolCallResumeEntry {
  toolCallId: string;
  toolName: string;
  rawInput: Record<string, unknown>;
}

export interface ApprovedPermissionResumePayload {
  clientRequestId: string;
  nextRound: number;
  requestData: Record<string, unknown>;
  toolCallId: string;
  toolName: string;
  rawInput: Record<string, unknown>;
  /**
   * Every call blocked by the permission pause, in `tool_use` order
   * (`[0]` === the call that owns the pending request). When absent the
   * resume falls back to the single legacy `toolCallId`/`rawInput` pair.
   */
  blockedToolCalls?: BlockedToolCallResumeEntry[];
  observability?: ToolCallObservabilityAnnotation;
}

export function buildStreamToolObservability(input: {
  metadataJson: string;
  presentedToolName: string;
}): ToolCallObservabilityAnnotation {
  try {
    JSON.parse(input.metadataJson) as Record<string, unknown>;
  } catch {
    // Ignore malformed metadata and fall back to canonical observability only.
  }

  return {
    presentedToolName: input.presentedToolName,
    canonicalToolName: resolveCanonicalName(input.presentedToolName),
    adapterVersion: '1.0.0',
  };
}

interface StreamInteractionModes {
  dialogueMode?: DialogueMode;
  yoloMode: boolean;
}

interface StreamAccumulationState {
  toolCalls: Map<string, { toolName: string; inputText: string }>;
}

export interface TaskRuntimeGuardContext {
  lastToolSignature: string | null;
  maxConsecutiveRepeatedToolCalls: number;
  repeatedToolSignatureCount: number;
}

export function createTaskRuntimeGuardContext(
  metadataJson: string,
): TaskRuntimeGuardContext | null {
  void metadataJson;
  return null;
}

export function recordTaskToolCallOrThrow(
  guardContext: TaskRuntimeGuardContext | null | undefined,
  toolName: string,
  inputText: string,
): void {
  if (!guardContext) {
    return;
  }

  const normalizedSignature = `${toolName}:${inputText.trim()}`;
  if (guardContext.lastToolSignature === normalizedSignature) {
    guardContext.repeatedToolSignatureCount += 1;
  } else {
    guardContext.lastToolSignature = normalizedSignature;
    guardContext.repeatedToolSignatureCount = 1;
  }

  if (guardContext.repeatedToolSignatureCount > guardContext.maxConsecutiveRepeatedToolCalls) {
    throw new Error(
      `子代理连续重复调用同一工具已达到上限（${guardContext.maxConsecutiveRepeatedToolCalls}）。`,
    );
  }
}

/**
 * Determine whether the given model string should use `patch` (the
 * OpenAI v1 Responses-API patch tool) instead of the generic
 * `edit / multi_edit / write` triplet for code mutations.
 *
 * Mirrors opencode's `tool/registry.ts` filter logic
 * (@/temp/opencode/packages/opencode/src/tool/registry.ts:309-312):
 *
 * ```ts
 * const usePatch =
 *   input.modelID.includes("gpt-") &&
 *   !input.modelID.includes("oss") &&
 *   !input.modelID.includes("gpt-4")
 * ```
 *
 * Rationale: GPT-5 generation models are trained to emit unified-diff
 * patches via `patch` and degrade noticeably when handed
 * `edit/write`. GPT-4 / open-source forks (`*oss*`) still expect
 * `edit/write`. Anthropic and other providers always use `edit/write`
 * here because they have their own tool-call shape and don't ship
 * `patch` training data.
 *
 * Returns:
 * - `true`  → emit `patch`, hide `edit/multi_edit/write`
 * - `false` → emit `edit/multi_edit/write`, hide `patch`
 * - `null`  → "I don't know" (model id missing) — caller should fall
 *             back to the legacy expose-everything surface so that
 *             dev fixtures / tests / callers that haven't plumbed the
 *             model selection in keep working unchanged.
 */
export function shouldUseApplyPatch(modelId: string | undefined): boolean | null {
  if (typeof modelId !== 'string' || modelId.length === 0) return null;
  const lower = modelId.toLowerCase();
  return lower.includes('gpt-') && !lower.includes('oss') && !lower.includes('gpt-4');
}

const MODEL_AWARE_TOOL_FILTER_DISABLED =
  globalThis.process?.env?.['OPENAWORK_DISABLE_MODEL_AWARE_TOOL_FILTER'] === '1';

export function getEnabledTools(
  webSearchEnabled: boolean,
  ctx: {
    effectiveSkills?: EffectiveSkill[];
    modelId?: string;
    includeBotTools?: boolean;
  } = {},
) {
  // When the operator opts out we fall back to the pre-PR-A behaviour:
  // every model sees both `patch` and `edit/write`, leaving tool
  // selection up to the model. This is the escape hatch for sites that
  // depend on a homogeneous tool surface across providers — set
  // `OPENAWORK_DISABLE_MODEL_AWARE_TOOL_FILTER=1` to enable.
  const usePatch = MODEL_AWARE_TOOL_FILTER_DISABLED ? null : shouldUseApplyPatch(ctx.modelId);

  return buildGatewayToolDefinitions(ctx).filter((tool) => {
    const name = tool.function.name;
    if (name === 'websearch' || name === 'webfetch') {
      return webSearchEnabled;
    }
    // Three-state: null means "no model-aware decision available" →
    // legacy expose-everything; true/false drive the patch-vs-edit
    // mutual exclusion.
    if (usePatch === null) return true;
    if (name === 'patch') return usePatch;
    if (name === 'edit' || name === 'multi_edit' || name === 'write') {
      return !usePatch;
    }
    return true;
  });
}

function createAbortError(): Error {
  const error = new Error('Stream cancelled');
  error.name = 'AbortError';
  return error;
}

export { createRunEventMeta } from './stream-sse-encoder.js';

function resolveStreamRouteProviderId(route: ModelRouteConfig): string | undefined {
  return route.providerId ?? route.providerType;
}

export function createStreamUpstreamRouteChunk(
  route: ModelRouteConfig,
  runId: string,
  sequence: { value: number },
  requestId?: string,
) {
  const providerId = resolveStreamRouteProviderId(route);
  return {
    type: 'upstream_route' as const,
    modelId: route.model,
    ...(providerId ? { providerId } : {}),
    ...(requestId ? { requestId } : {}),
    ...createRunEventMeta(runId, sequence),
  };
}

export function buildRouteOnlyUpstreamSummary(
  route: ModelRouteConfig,
  stopReason: UpstreamStreamSummary['stopReason'],
): UpstreamStreamSummary {
  const providerId = resolveStreamRouteProviderId(route);
  return {
    stopReason,
    textDeltaCount: 0,
    reasoningDeltaCount: 0,
    toolCallDeltaCount: 0,
    ...(route.model ? { modelId: route.model } : {}),
    ...(providerId ? { providerId } : {}),
    sawDone: false,
    sawError: stopReason === 'error',
    stalled: stopReason === 'error',
  };
}

export interface FinishTerminalInstructionTurnInput {
  clientRequestId: string;
  eventSequence: { value: number };
  flush: () => void;
  /** 仅正常轮记录 turn outcome；审批续跑沿用原语义不写。 */
  markCompletedOutcome: boolean;
  metadataJson: string;
  /** 日志上下文：stream（正常轮）/ resume（审批续跑）。 */
  logContext: 'stream' | 'resume';
  route: ModelRouteConfig;
  runId: string;
  sessionId: string;
  /** 终态收敛为 idle（存在 pending 交互时由调用方传 false）。 */
  setSessionIdle: boolean;
  userId: string;
  writeDone: (chunk: RunEvent) => void;
}

/**
 * reception 终结指令（reply_direct / request_user_input / route_to_orchestrate）
 * 成功执行后的统一收尾。正常轮（stream.ts）与审批续跑（stream-runtime.ts）共用，
 * 避免两条入口的终态顺序 / 状态广播 / 记忆提取各写一份后漂移。
 */
export function finishTerminalInstructionTurn(input: FinishTerminalInstructionTurnInput): void {
  input.writeDone({
    type: 'done',
    stopReason: 'end_turn',
    requestId: input.clientRequestId,
    upstreamSummary: buildRouteOnlyUpstreamSummary(input.route, 'end_turn'),
    ...createRunEventMeta(input.runId, input.eventSequence),
  });
  input.flush();
  console.log(
    '[STREAM_DONE] session',
    input.sessionId,
    'stopReason: end_turn (terminal builtin instruction)',
  );
  if (input.markCompletedOutcome) {
    markSessionTurnOutcome({
      outcome: 'completed',
      sessionId: input.sessionId,
      userId: input.userId,
    });
  }
  if (input.setSessionIdle) {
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
      clientRequestId: input.clientRequestId,
      metadataJson: input.metadataJson,
    });
  } catch (error: unknown) {
    logGatewayWarn(`memory auto extraction failed after ${input.logContext} completion`, error);
  }
}

function buildMissingToolArgumentsMessage(toolName: string, workingDirectory?: string): string {
  // 未绑定会话不要再示范 /absolute/...，否则模型重试仍会撞 POSIX 根路径。
  const examplePath = workingDirectory ?? resolveUnboundSessionWorkspaceFallback();

  if (toolName === 'list') {
    return `Tool "list" was called without arguments. Retry with JSON like {"path":"${examplePath}","depth":2}.`;
  }

  if (toolName === 'bash') {
    return `Tool "bash" was called without arguments. Retry with JSON like {"command":"pwd","workdir":"${examplePath}"}.`;
  }

  if (toolName === 'write') {
    return `Tool "write" was called without arguments. Retry with JSON like {"path":"${examplePath}/example.txt","content":"file content here"}.`;
  }

  if (toolName === 'edit') {
    return `Tool "edit" was called without arguments. Retry with JSON like {"path":"${examplePath}/example.txt","old_string":"text to find","new_string":"replacement text"}.`;
  }

  if (toolName === 'submit_patch') {
    return `Tool "submit_patch" was called without arguments. Retry with JSON like {"patch":"diff content","description":"patch description"}.`;
  }

  return `Tool "${toolName}" was called without arguments. Retry with a non-empty JSON object that matches the tool schema.`;
}

/**
 * 需要校验非空参数的关键工具集合。
 * 这些工具如果被空参数调用（rawInput 为空对象或 normalizedInputText 为空），
 * 会直接返回错误提示，避免发到 sandbox 层再失败浪费往返。
 * 导出供守卫测试锁定「自助管理类工具必须登记」（新增管理工具时同步补全）。
 */
export const TOOLS_REQUIRING_NON_EMPTY_ARGS = new Set([
  'list',
  'bash',
  'write',
  'edit',
  'multi_edit',
  'patch',
  'submit_patch',
  // 委派工具：历史别名 `task` 与规范名 `subagent`（`TASK_TOOL_NAME`）同属一个工具，
  // 空参调用都应被前置拦截（261102 规范名收敛遗留项 #5）。
  'task',
  'subagent',
  'task_create',
  'session_checkpoint',
  'todowrite',
  'subtodowrite',
  'mcp_call',
  'mcp_manage_servers',
  'memory_manage',
  'skill_manage',
  'plugin_manage',
  'schedule_manage',
  'agent_manage',
  'team_workspace_manage',
]);

function isMissingRequiredToolArguments(
  toolName: string,
  normalizedInputText: string,
  rawInput: Record<string, unknown>,
): boolean {
  if (normalizedInputText.length === 0) {
    return true;
  }

  if (!TOOLS_REQUIRING_NON_EMPTY_ARGS.has(toolName)) {
    return false;
  }

  return Object.keys(rawInput).length === 0;
}

function isDialogueMode(value: unknown): value is DialogueMode {
  return value === 'clarify' || value === 'coding' || value === 'programmer';
}

/**
 * 解析本轮落库 / 展示的用户可见消息。
 *
 * `teamResumeRootSessionId` 只表示「需要注入团队恢复上下文」，并不等于「这是一条
 * 纯恢复请求」：
 *   - 真正的后台恢复轮由 `buildTeamResumeBackgroundRequestData` 传入 message /
 *     displayMessage = 「恢复团队会话」；
 *   - 执行层 / 审查层 runner 也必须传 `teamResumeRootSessionId` 才能拿到团队上下文，
 *     但它们的 `requestData.message` 是完整的任务派发提示词（角色协议 + 目标 + 上下文）。
 *
 * 旧实现只要带 `teamResumeRootSessionId` 就把用户消息一律改写成「恢复团队会话」，
 * 把 executor / reviewer 的任务派发提示词整段丢弃 —— 模型只看到一句「恢复团队会话」，
 * 既不知道被派了什么任务，也看不到验收/完成协议，最终以「缺 submit_execution_result」
 * 失败（执行层任务连续 protocol-failure 的直接原因）。
 */
export function resolveStreamUserVisibleMessage(input: {
  displayMessage?: string;
  requestMessage: string;
  teamResumeRootSessionId?: string;
}): string {
  if (!input.teamResumeRootSessionId) {
    return input.requestMessage;
  }
  return input.displayMessage ?? input.requestMessage;
}

export async function resolveStreamInteractionModes(input: {
  metadataJson: string;
  requestData: StreamRequest;
  userId?: string;
  sessionId?: string;
  /** 测试注入口：生产默认走辅助 LLM + 结构化工具调用。 */
  classifyDiscussionMode?: (message: string) => Promise<{ discussOnly: boolean }>;
}): Promise<StreamInteractionModes> {
  const metadata = parseSessionMetadataJson(input.metadataJson);
  // 来源托管会话（渠道 / 定时任务）没有对话模式：**请求级与 metadata 一律忽略**。
  //
  // 通道侧入站回合由服务端自建 StreamRequest（不带 dialogueMode），此前只能靠
  // metadata 兜底；一旦 metadata 被网页端误写入 `dialogueMode: 'clarify'`，澄清的
  // 只读白名单会连渠道回复工具一起过滤掉（渠道会话无法回消息）。网页端误发请求级
  // `dialogueMode` 同理——该值对这些会话本就没有语义，忽略才是正确收敛。
  if (isSourceManagedSessionMetadata(metadata)) {
    const requestPermissionMode = input.requestData.permissionMode;
    return {
      dialogueMode: undefined,
      yoloMode:
        requestPermissionMode !== undefined
          ? requestPermissionMode === 'yolo'
          : (input.requestData.yoloMode ?? resolveSessionPermissionMode(metadata) === 'yolo'),
    };
  }
  const metadataDialogueMode = isDialogueMode(metadata['dialogueMode'])
    ? metadata['dialogueMode']
    : undefined;
  // 请求级覆盖优先：新档位字段（规范键） > 旧布尔字段 > 会话 metadata 解析出的档位。
  // 仅带布尔 yoloMode 的历史会话仍经 resolveSessionPermissionMode 兜底判定为 yolo。
  const requestPermissionMode = input.requestData.permissionMode;
  const yoloMode =
    requestPermissionMode !== undefined
      ? requestPermissionMode === 'yolo'
      : (input.requestData.yoloMode ?? resolveSessionPermissionMode(metadata) === 'yolo');
  const requestedDialogueMode = input.requestData.dialogueMode ?? metadataDialogueMode;

  // 普通用户会话的新对话保护：默认 coding / programmer 模式下，如果用户本轮只是
  // 讨论方案或咨询设计/实现思路，本轮自动以 clarify（只读工具白名单 + 方案澄清提示词）
  // 执行，避免「我只是想聊聊方案」被模型顺手落盘实现。只影响本轮，不持久改会话模式；
  // 团队会话 / 子代理 / 渠道 / 定时任务不走这条覆盖（团队由 reception-router 的 discuss
  // 分支处理，子代理继承任务上下文，来源会话本来就没有对话模式）。
  const isTeamOrDerivedSession =
    typeof metadata['teamWorkspaceId'] === 'string' ||
    metadata['teamDefinition'] !== undefined ||
    metadata['teamRoleInstance'] !== undefined ||
    typeof metadata['parentSessionId'] === 'string' ||
    metadata['createdByTool'] === 'task' ||
    (typeof metadata['clarificationIntent'] === 'string' &&
      metadata['clarificationIntent'].trim().length > 0) ||
    typeof input.requestData.teamTaskThreadId === 'string';
  // 普通用户会话的方案讨论保护：是否「只是讨论方案」由 AI 结构化判定，
  // 不再用关键词正则（见 capability/discussion-intent.ts）。AI 不可用/无配置时
  // 保持请求自己的对话模式（fail-open），不阻断正常发送。
  let autoDiscussionMode = false;
  const message = input.requestData.message;
  const needsDiscussionCheck =
    !isTeamOrDerivedSession &&
    (requestedDialogueMode === 'coding' || requestedDialogueMode === 'programmer') &&
    typeof message === 'string' &&
    message.trim().length > 0;
  if (needsDiscussionCheck && typeof message === 'string') {
    try {
      let decision: { discussOnly: boolean } | null = null;
      if (input.classifyDiscussionMode) {
        decision = await input.classifyDiscussionMode(message);
      } else if (input.userId) {
        const userId = input.userId;
        const { resolveAuxiliaryLlmConfig } = await import('../provider/auxiliary-llm-config.js');
        const { requestWorkflowLlmObject } = await import('./workflow-llm.js');
        const llmConfig = await resolveAuxiliaryLlmConfig(userId);
        if (llmConfig) {
          decision = await classifyDiscussionModeByAi({
            message,
            callDecision: ({ system, prompt, toolName, toolDescription, schema, signal }) =>
              requestWorkflowLlmObject({
                apiBaseUrl: llmConfig.apiBaseUrl,
                apiKey: llmConfig.apiKey,
                model: llmConfig.model,
                ...(llmConfig.providerType ? { providerType: llmConfig.providerType } : {}),
                ...(llmConfig.upstreamProtocol
                  ? { upstreamProtocol: llmConfig.upstreamProtocol }
                  : {}),
                ...(llmConfig.openaiFastMode === true ? { openaiFastMode: true } : {}),
                signal,
                system,
                prompt,
                schema,
                toolName,
                toolDescription,
                temperature: 0.1,
                usageContext: {
                  userId,
                  sessionId: input.sessionId ?? '',
                  layer: null,
                  ...(typeof input.requestData.clientRequestId === 'string'
                    ? { clientRequestId: input.requestData.clientRequestId }
                    : {}),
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
              }),
          });
        }
      }
      autoDiscussionMode = decision?.discussOnly === true;
    } catch (err) {
      logGatewayWarn(
        `[stream] 方案讨论模式 AI 判定失败，保持原对话模式：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return {
    dialogueMode: autoDiscussionMode ? 'clarify' : requestedDialogueMode,
    yoloMode,
  };
}

export function createToolResultRequestId(clientRequestId: string, toolCallId: string): string {
  return `${clientRequestId}:tool:${toolCallId}`;
}

export async function executeToolCalls(input: {
  agentId?: string;
  clientRequestId: string;
  executionContext?: SandboxExecutionContext;
  enabledToolNames: Set<string>;
  eventSequence: { value: number };
  runId: string;
  signal: AbortSignal;
  sessionContext: SessionStreamContext;
  sessionId: string;
  state: StreamAccumulationState;
  taskRuntimeGuardContext?: TaskRuntimeGuardContext | null;
  turnFileDiffs?: Map<string, FileDiffContent>;
  userId: string;
  writeChunk: (chunk: RunEvent) => void;
  workspaceRoot?: string;
}): Promise<{
  hasPendingPermission: boolean;
  pendingToolCallIds: string[];
  terminalInstructionExecuted: boolean;
}> {
  const sandbox = createDefaultSandbox([], { userId: input.userId, sessionId: input.sessionId });
  const sessionMetadata = parseSessionMetadataJson(input.sessionContext.metadataJson);
  // 递归解析 workingDirectory：team 子 session 可能没有直接设置，
  // 需要通过父 session 链向上查找，确保工具拿到正确的工作区路径。
  const directWorkingDirectory =
    typeof sessionMetadata['workingDirectory'] === 'string'
      ? sessionMetadata['workingDirectory']
      : undefined;
  const resolvedWorkingDirectory =
    directWorkingDirectory ??
    resolveSessionWorkspacePath({
      metadataJson: input.sessionContext.metadataJson,
      sessionId: input.sessionId,
      userId: input.userId,
    }) ??
    undefined;
  const workingDirectory = resolvedWorkingDirectory;

  // Dynamic tool loading: scan workspace {tool,tools}/*.{js,ts} for custom tools
  const effectiveWorkspaceRoot = input.workspaceRoot ?? workingDirectory;
  if (effectiveWorkspaceRoot) {
    try {
      const dynamicTools = await loadDynamicToolsForWorkspace(
        effectiveWorkspaceRoot,
        input.sessionId,
      );
      if (dynamicTools.length > 0) {
        sandbox.registerDynamicTools(dynamicTools);
        for (const dt of dynamicTools) {
          input.enabledToolNames.add(dt.name);
        }
      }
    } catch (err) {
      logGatewayWarn(
        `[stream] Failed to load dynamic tools for ${effectiveWorkspaceRoot}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let hasPendingPermission = false;
  // 成功执行了「终结指令」（reception 的 reply_direct / request_user_input /
  // route_to_orchestrate）：本轮用户交互已经完成，调用方必须结束轮次循环，不得
  // 再向模型发起下一轮（否则模型在 tool_result 后会被再次唤醒反复调终结指令）。
  let terminalInstructionExecuted = false;
  // 角色层与终结指令判定按会话固定，循环内不重复解析。
  const callerRoleLayer = resolveTeamSessionRoleLayer(input.sessionContext.roleLayer);
  // Calls blocked by the current pause, in `tool_use` order. `[0]` is the call
  // that owns the pending permission request; the rest are held-back siblings.
  const blockedToolCalls: Array<{
    toolCallId: string;
    toolName: string;
    rawInput: Record<string, unknown>;
  }> = [];
  let blockingPermissionRequestId: string | undefined;

  for (const [toolCallId, toolCall] of input.state.toolCalls.entries()) {
    if (input.signal.aborted) {
      throw createAbortError();
    }

    const normalizedInputText = toolCall.inputText.trim();
    // Canonicalize once so every pre-dispatch guard/injection/reminder keys off
    // the resolved tool identity (`functions.write` / `Write` / `TaskList`
    // all resolve to their canonical name) instead of the raw model-emitted name.
    const canonicalToolName = normalizeToolNameForEnablement(toolCall.toolName);

    // Batch permission gate (route B): once a sibling is awaiting approval, only
    // side-effect-free read tools may keep running. Everything else is held back
    // and resumed together after approval, so the next upstream request still
    // carries the whole batch's tool_results in `tool_use` order.
    //
    // Deliberately placed BEFORE `recordTaskToolCallOrThrow`: a held-back call is
    // never executed, so it must not feed the doom-loop counter (recording it
    // could trip the guard and fail the whole turn for a call that never ran).
    if (
      hasPendingPermission &&
      !isPermissionSafeSiblingTool(
        canonicalToolName,
        parseToolInput(toolCall.inputText),
        parseSessionMetadataJson(
          sqliteGet<{ metadata_json: string }>(
            'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
            [input.sessionId, input.userId],
          )?.metadata_json ?? '{}',
        ),
      )
    ) {
      blockedToolCalls.push({
        toolCallId,
        toolName: toolCall.toolName,
        rawInput: parseToolInput(toolCall.inputText),
      });
      continue;
    }

    recordTaskToolCallOrThrow(
      input.taskRuntimeGuardContext,
      canonicalToolName,
      normalizedInputText,
    );
    const parsedInput = parseToolInput(toolCall.inputText);
    const request = {
      toolCallId,
      toolName: toolCall.toolName,
      rawInput: parsedInput,
    };

    // Prometheus MD-only guard (oh-my-opencode prometheus-md-only pattern):
    // Block Prometheus from writing outside .sisyphus/*.md, inject read-only
    // warning on task delegation, and workflow reminder on plan writes.
    const currentAgentId = input.agentId ?? '';
    // 已绑定：用会话路径；未绑定：回退到桌面端默认目录（禁止 process.cwd() 落到盘符根）。
    const workspaceRoot =
      input.workspaceRoot ?? workingDirectory ?? resolveUnboundSessionWorkspaceFallback();
    const prometheusGuard = checkPrometheusToolGuard({
      agentId: currentAgentId,
      toolName: canonicalToolName,
      filePath: (parsedInput['filePath'] ??
        parsedInput['path'] ??
        parsedInput['file'] ??
        '') as string,
      prompt: (parsedInput['prompt'] ?? '') as string,
      workspaceRoot,
    });
    if (!prometheusGuard.blocked) {
      // Only inject prompt modifications when the tool call will actually execute
      if (prometheusGuard.injectConsultWarning && typeof parsedInput['prompt'] === 'string') {
        parsedInput['prompt'] = PLANNING_CONSULT_WARNING + parsedInput['prompt'];
      }

      // Atlas guard (oh-my-opencode atlas pattern):
      // Keep delegated work focused without requiring Sisyphus to delegate small edits.
      const atlasGuard = checkAtlasGuard({
        agentId: currentAgentId,
        toolName: canonicalToolName,
        filePath: (parsedInput['filePath'] ??
          parsedInput['path'] ??
          parsedInput['file'] ??
          '') as string,
        prompt: (parsedInput['prompt'] ?? '') as string,
      });

      // Inject single-task directive for delegate_task from orchestrators
      if (atlasGuard.injectSingleTaskDirective && typeof parsedInput['prompt'] === 'string') {
        parsedInput['prompt'] = SINGLE_TASK_DIRECTIVE + parsedInput['prompt'];
      }

      // Sisyphus Junior notepad directive (oh-my-opencode sisyphus-junior-notepad pattern):
      // When orchestrator delegates tasks, inject notepad location and plan read-only directive.
      if (
        (canonicalToolName === 'task' || canonicalToolName === 'delegate_task') &&
        typeof parsedInput['prompt'] === 'string' &&
        shouldInjectNotepadDirective(currentAgentId, parsedInput['prompt'])
      ) {
        parsedInput['prompt'] = NOTEPAD_DIRECTIVE + parsedInput['prompt'];
      }
    }

    // Doom loop detection (mirrors opencode processor.ts):
    // If the same tool is called with the same arguments N consecutive times,
    // emit a synthetic error result to break the loop and warn the LLM.
    //
    // We only record an entry into the loop history once we've confirmed
    // the call would otherwise dispatch normally — schema validation
    // failures, missing-arg short-circuits and Prometheus blocks are
    // *not* recorded. Recording them would inflate the counter on
    // recoverable mistakes (e.g. a model that forgets `description`
    // for `bash` three times in a row would get flagged as a doom loop
    // even though each retry is a different attempt to fix the schema).
    const willDispatch =
      !prometheusGuard.blocked &&
      !isMissingRequiredToolArguments(canonicalToolName, normalizedInputText, parsedInput) &&
      isEnabledToolName(canonicalToolName, input.enabledToolNames);
    const isDoomLoop =
      willDispatch && peekDoomLoop(input.sessionId, canonicalToolName, parsedInput);
    if (willDispatch && !isDoomLoop) {
      recordDoomLoopEntry(input.sessionId, canonicalToolName, parsedInput);
    }

    const result = isDoomLoop
      ? {
          toolCallId,
          toolName: toolCall.toolName,
          output: `⚠️ Doom loop detected: Tool "${toolCall.toolName}" has been called with identical arguments 3 consecutive times. You may be stuck in a loop. Please try a different approach or different arguments.`,
          isError: true,
          durationMs: 0,
        }
      : prometheusGuard.blocked
        ? {
            toolCallId,
            toolName: toolCall.toolName,
            output: prometheusGuard.blockMessage ?? 'Operation blocked by Prometheus guard.',
            isError: true,
            durationMs: 0,
          }
        : isMissingRequiredToolArguments(canonicalToolName, normalizedInputText, parsedInput)
          ? {
              toolCallId,
              toolName: toolCall.toolName,
              output: buildMissingToolArgumentsMessage(toolCall.toolName, workingDirectory),
              isError: true,
              durationMs: 0,
            }
          : isEnabledToolName(canonicalToolName, input.enabledToolNames)
            ? await sandbox.execute(request, input.signal, input.sessionId, {
                ...input.executionContext,
                // 单条可流式工具（bash）的实时输出：与 batch 子行复用同一份
                // `tool_progress` / `_batchProgress` 数据通道。
                onPartialOutput: buildSingleToolPartialOutputWriter({
                  toolCallId,
                  toolName: toolCall.toolName,
                  clientRequestId: input.clientRequestId,
                  writeChunk: input.writeChunk,
                }),
                onBatchProgress: (subTools, completedCount, totalCount) => {
                  input.writeChunk({
                    type: 'tool_progress',
                    toolCallId,
                    toolName: toolCall.toolName,
                    subTools,
                    completedCount,
                    totalCount,
                    clientRequestId: input.clientRequestId,
                    occurredAt: Date.now(),
                  });
                },
              })
            : {
                toolCallId,
                toolName: toolCall.toolName,
                output: `Tool "${toolCall.toolName}" is not enabled for this request`,
                isError: true,
                durationMs: 0,
              };

    // Delegate task retry (oh-my-opencode delegate-task-retry pattern):
    // When task/delegate_task returns an error, detect the pattern and append
    // retry guidance so the LLM can self-correct on the next turn.
    if (
      typeof result.output === 'string' &&
      (canonicalToolName === 'task' || canonicalToolName === 'delegate_task')
    ) {
      const delegateError = detectDelegateTaskError(result.output);
      if (delegateError) {
        result.output += buildRetryGuidance(delegateError);
      }
    }

    // Atlas guard post-processing (oh-my-opencode atlas pattern):
    // Append verification reminder + boulder progress after delegate_task for orchestrators.
    // Keep direct-write reminders for Atlas and Zeus, not for Sisyphus.
    if (typeof result.output === 'string' && ORCHESTRATOR_AGENT_IDS.has(currentAgentId)) {
      const atlasReminder = await buildAtlasPostProcessReminder({
        agentId: currentAgentId,
        toolName: canonicalToolName,
        sessionId: input.sessionId,
        workspaceRoot,
      });
      if (atlasReminder) {
        result.output += atlasReminder;
      }
    }

    // Prometheus workflow reminder (oh-my-opencode prometheus-md-only pattern):
    // When Prometheus writes a plan file, append the mandatory workflow reminder.
    if (prometheusGuard.injectWorkflowReminder) {
      if (typeof result.output === 'string') {
        result.output += PROMETHEUS_WORKFLOW_REMINDER;
      } else if (result.output && typeof result.output === 'object') {
        (result.output as Record<string, unknown>)['_workflowReminder'] =
          PROMETHEUS_WORKFLOW_REMINDER.trim();
      }
    }

    // Empty task response detector (oh-my-opencode empty-task-response-detector pattern):
    // When the task tool returns an empty response, append a warning so the
    // LLM knows the task didn't produce output (rather than assuming success).
    if (typeof result.output === 'string') {
      result.output = detectEmptyTaskResponse(toolCall.toolName, result.output);
    }

    // Task resume info (oh-my-opencode task-resume-info pattern):
    // When task/delegate_task output contains a session ID, append a
    // "to continue" hint so the LLM knows how to resume the task later.
    if (typeof result.output === 'string') {
      result.output = appendTaskResumeInfo(toolCall.toolName, result.output);
    }

    // Comment checker (oh-my-opencode comment-checker pattern):
    // Detect AI-generated comments in write/edit tool output and append warning.
    result.output = checkAiComments(toolCall.toolName, result.output);

    // Non-interactive env (oh-my-opencode non-interactive-env pattern):
    // Warn about banned interactive commands in bash tool output.
    if (typeof result.output === 'string' && toolCall.toolName.toLowerCase() === 'bash') {
      const bashInput = toolCall.inputText ?? '';
      const niCheck = checkNonInteractiveBash(bashInput);
      if (niCheck.hasBannedCommand && niCheck.bannedCommand) {
        result.output += '\n' + buildBannedCommandWarning(niCheck.bannedCommand);
      }
    }

    // 终结指令（内置指令里标了 `terminal: true` 的那些）：成功即代表本轮回复/
    // 派发/追问已完成，必须结束轮次循环。失败（schema 校验错 / doom loop 等）
    // 不算终结，仍交给模型自纠。
    if (
      !result.isError &&
      callerRoleLayer !== null &&
      isTerminalBuiltinInstruction(canonicalToolName, callerRoleLayer)
    ) {
      terminalInstructionExecuted = true;
    }

    const observability = buildStreamToolObservability({
      metadataJson: input.sessionContext.metadataJson,
      presentedToolName: toolCall.toolName,
    });

    const tracedFileDiffs = input.turnFileDiffs
      ? traceFileDiffs({
          clientRequestId: input.clientRequestId,
          diffs: collectFileDiffsFromToolOutput(result.output),
          observability,
          requestId: createToolResultRequestId(input.clientRequestId, toolCallId),
          toolCallId,
          toolName: toolCall.toolName,
        })
      : [];

    // 注意：这里不再预截断 `result.output`。持久化归一（200k 字符，超限时把
    // **全文**落盘）与客户端事件的归一都在各自的 build 函数里完成；提前截断会
    // 让 spill 只能落盘截断后的内容（D 的保真要求）。
    appendSessionMessageV2({
      sessionId: input.sessionId,
      userId: input.userId,
      role: 'tool',
      content: [
        buildToolResultContent({
          toolCallId,
          toolName: toolCall.toolName,
          sessionId: input.sessionId,
          clientRequestId: input.clientRequestId,
          output: result.output,
          isError: result.isError,
          ...(result.attachments ? { attachments: result.attachments } : {}),
          fileDiffs: tracedFileDiffs,
          pendingPermissionRequestId: result.pendingPermissionRequestId,
          observability,
        }),
      ],
      clientRequestId: createToolResultRequestId(input.clientRequestId, toolCallId),
      replaceExisting: true,
    });

    if (input.turnFileDiffs) {
      mergeFileDiffs(input.turnFileDiffs, tracedFileDiffs);
      if (tracedFileDiffs.length > 0) {
        await persistSessionFileDiffs({
          sessionId: input.sessionId,
          userId: input.userId,
          clientRequestId: input.clientRequestId,
          requestId: createToolResultRequestId(input.clientRequestId, toolCallId),
          toolName: toolCall.toolName,
          toolCallId,
          observability,
          diffs: tracedFileDiffs,
        });
      }
    }

    input.writeChunk(
      buildToolResultRunEvent({
        toolCallId,
        toolName: toolCall.toolName,
        clientRequestId: input.clientRequestId,
        output: result.output,
        isError: result.isError,
        ...(result.attachments ? { attachments: result.attachments } : {}),
        fileDiffs: tracedFileDiffs,
        pendingPermissionRequestId: result.pendingPermissionRequestId,
        observability,
        eventMeta: createRunEventMeta(input.runId, input.eventSequence),
      }),
    );

    // ─── Team tabs data: tool call event ─────────────────────────────
    if (input.sessionContext.roleLayer) {
      const { publishTeamToolCallEvent } = await import('./stream-team-events.js');
      publishTeamToolCallEvent({
        userId: input.userId,
        sessionId: input.sessionId,
        sessionContext: input.sessionContext,
        agentId: input.agentId ?? null,
        toolName: toolCall.toolName,
        durationMs: result.durationMs ?? 0,
        success: !result.isError,
        clientRequestId: input.clientRequestId,
        errorMessage:
          result.isError && typeof result.output === 'string'
            ? result.output.slice(0, 200)
            : undefined,
      });
    }

    if (result.pendingPermissionRequestId) {
      console.log(
        '[PERMISSION_PAUSE] pending permission detected for tool',
        toolCall.toolName,
        'requestId=',
        result.pendingPermissionRequestId,
        'continuing with read-only siblings',
      );
      hasPendingPermission = true;
      blockingPermissionRequestId ??= result.pendingPermissionRequestId;
      // The blocked call itself is part of the batch that resumes after approval.
      blockedToolCalls.push({
        toolCallId,
        toolName: toolCall.toolName,
        rawInput: parsedInput,
      });
      continue;
    }
  }

  if (hasPendingPermission && blockingPermissionRequestId) {
    recordBlockedToolCallsForPendingRequest(blockingPermissionRequestId, blockedToolCalls);
  }

  return {
    hasPendingPermission,
    pendingToolCallIds: blockedToolCalls.map((call) => call.toolCallId),
    terminalInstructionExecuted,
  };
}

export function createStreamExecutionContext(
  clientRequestId: string,
  nextRound: number,
  requestData: StreamRequest,
  userId?: string,
): SandboxExecutionContext {
  return {
    clientRequestId,
    nextRound,
    requestData,
    ...(userId ? { userId } : {}),
  };
}

export { runModelRound } from './stream-model-round.js';

export async function handleStreamRequest(input: {
  headers: Record<string, string | string[] | undefined>;
  ip: string;
  method: string;
  onStarted?: () => void;
  path: string;
  requestData: StreamRequest;
  sessionContext: SessionStreamContext;
  sessionId: string;
  teamResumeRootSessionId?: string;
  /**
   * 从既有历史继续执行一轮（唤醒），而不是开启一个新的用户轮。
   *
   * 用途：网关注入的合成通知（如子代理完成）已落库、且对模型表现为 `user` 轮，
   * 此时只需触发执行——**不持久化用户消息、不派发用户消息插件事件、不计入「用户手动交互」**。
   * 未设置时（`undefined`/`false`）所有既有行为逐字节保持不变。
   *
   * 对齐上游 opencode 的 `sessions.synthetic` + `execution.wake` 两段语义。
   */
  continueFromHistory?: boolean;
  /**
   * Optional external abort signal. When the caller's transport (e.g. an SSE
   * connection) drops, aborting this signal will propagate to the internal
   * abortController and cancel the in-flight model run. This prevents the
   * in-flight slot from being held forever when the client disconnects, which
   * otherwise causes EventSource auto-reconnects to deadlock waiting for the
   * stale execution to finish.
   */
  signal?: AbortSignal;
  transport: 'SSE' | 'WS';
  user: JwtPayload;
  writeChunk: (chunk: RunEvent) => void;
}): Promise<HandleStreamResult> {
  const requestData = resolveStreamRequestUpstreamRetry({
    metadataJson: input.sessionContext.metadataJson,
    requestData: input.requestData,
    userId: input.user.sub,
  });
  const reservation = reserveInFlightStreamRequest({
    clientRequestId: requestData.clientRequestId,
    sessionId: input.sessionId,
    userId: input.user.sub,
  });
  if (!reservation.owner) {
    // 同一 `clientRequestId` 已经在别的连接上跑（典型：WS 在长工具执行期间断开，
    // 客户端用同一 id 回退到 `/stream/sse`）。
    //
    // 这里**必须接管实时事件**，不能 `await reservation.execution` 等整轮跑完再重放：
    // 那个写法会让「工具执行中的几分钟」在客户端完全静默（只有 10s 一次的心跳），
    // 界面停在「命令执行中」，用户只能整页刷新才能看到后续。接管语义见
    // `stream-takeover.ts` 的文件头说明。
    //
    // **绝不能在这里清「陈旧重放工件」**（`clearStaleReplayRequestArtifacts`）：
    // owner=false 说明这一轮还在跑，多轮工具调用中间态的最后一个 bookend 就是
    // `done: tool_use` → `tool_handoff`（`replayable: false`），清一次会把本轮已
    // 产出的 assistant/tool 消息、run events 一起删掉，模型下一轮直接丢掉工具结果
    // 从头重做（现场：WS 在 82s 的 bash 期间断开 → SSE 接管 → 19 条消息被清空 →
    // 复查从头再来一遍）。陈旧工件清理只属于 owner 路径：等这条 execution 结束、
    // 下一次同 id 请求进来时再按「是否失败终态」判断。
    return await takeoverInFlightStream({
      afterSeq: requestData.afterSeq,
      clientRequestId: requestData.clientRequestId,
      execution: reservation.execution,
      runId: randomUUID(),
      sessionId: input.sessionId,
      ...(input.signal ? { signal: input.signal } : {}),
      userId: input.user.sub,
      writeChunk: input.writeChunk,
    });
  }
  // 全局并发闸门的槽位租约（`reservation.owner === false` 时为 null）。
  // 必须在 `clearReservation` 之前声明：它会在每条退出路径上被释放。
  let runSlot: SessionRunSlotLease | null = null;
  const clearReservation = (): void => {
    clearInFlightStreamRequest({
      clientRequestId: requestData.clientRequestId,
      execution: reservation.execution,
      sessionId: input.sessionId,
    });
    // 线程级句柄与运行线程同生命周期：漏了这一步会让 stop-active 的第二级判据
    // 指向一条早已结束的运行（把「新起的一轮」误 abort）。
    clearRuntimeExecutionHandle({
      clientRequestId: requestData.clientRequestId,
      sessionId: input.sessionId,
      userId: input.user.sub,
    });
    // 先释放单飞锁再交还并发槽位：drain 唤醒的下一个请求要靠这张注册表判断
    // 「会话是不是仍在跑」（`scheduleComposerQueueAutoRun` 同理），顺序颠倒会让
    // 它看到自己。release 幂等，多条退出路径重复调用无副作用。
    runSlot?.release();
    runSlot = null;
  };
  const finishReservation = (result: HandleStreamResult): HandleStreamResult => {
    reservation.resolve(result);
    clearReservation();
    return result;
  };
  const failReservation = (error: unknown): never => {
    reservation.reject(error);
    clearReservation();
    throw error;
  };
  const abortController = reservation.abortController;
  if (input.signal) {
    if (input.signal.aborted) {
      abortController.abort();
    } else {
      input.signal.addEventListener('abort', () => abortController.abort(), { once: true });
    }
  }
  const runId = randomUUID();
  const wl = new WorkflowLogger();
  const ctx = createRequestContext(input.method, input.path, input.headers, input.ip);

  // ── 全局并发闸门 ─────────────────────────────────────────────────
  // 同一时间最多 N 个**后台** agent 回合在跑（上限来自设置页「连接 → 子代理 → 同时活跃上限」
  // / `user_settings.subagent_limits.maxActivePerRoot`，默认 4；不再读取环境变量），
  // 其余在这里排队。为什么需要：网关是 bun 单进程 + 同步 `bun:sqlite`，
  // N 个回合并行时彼此的 run-event 写入与工具状态回写会在事件循环上排队，结果
  // 是「大家都变慢」而不是「大家都能跑完」。
  //
  // `reservation.owner === false` 是同 clientRequestId 的单飞复用（它 await 的是
  // 别人已建立的 execution），不应该再占一个槽。
  //
  // 谁受约束：**只有后台**（cron / 渠道入站 / 子代理唤醒 / handoff / 待发队列自动续跑）。
  // 用户交互（非网关内部请求）**默认直接开跑、不进队列**——`acquireSessionRunSlot` 对它
  // 返回不记账的租约。旧行为（交互也排队、但优先于 background）用
  // `OPENAWORK_SESSION_CONCURRENCY_LIMITS_INTERACTIVE=1` 恢复；连后台也不限流用
  // `OPENAWORK_DISABLE_SESSION_RUN_CONCURRENCY=1`。
  //
  // 后台之所以必须留闸门：它**会自己累积**（子代理完成唤醒父会话、父会话再派生子代理；
  // 定时任务到点齐发），没有上界，而 `bun:sqlite` 的写入是同步的，累积起来会把整个
  // 事件循环拖死——那一次卡顿影响的是**所有人**，包括正在打字的用户。
  // 团队 executor/reviewer 回合（pm1-runner 显式带 teamTaskThreadId）走独立团队槽位池，
  // 使用单独的 `maxActiveTeamExecutors` 上限，不与 chat/cron/子代理唤醒的
  // `maxActivePerRoot` 通用后台池互相占位（当前配置只约束 chat/通用后台）。
  const isTeamExecutionRun =
    typeof requestData.teamTaskThreadId === 'string' &&
    requestData.teamTaskThreadId.trim().length > 0;
  const resolveRunConcurrencyLimit = (): number =>
    isTeamExecutionRun
      ? resolveTeamRunConcurrencyLimitForUser(input.user.sub)
      : resolveSessionRunConcurrencyLimitForUser(input.user.sub);
  if (reservation.owner) {
    const acquiredRunSlot = await acquireSessionRunSlot({
      // 优先级判定唯一收口在 `resolveSessionRunPriority`：团队的
      // `team-inbound:user_input:` 虽是网关生成的内部键，但它是「用户正在打字」，
      // 必须按 interactive 放行，否则用户在主对话里点击发送也会被挂上「排队中」。
      priority: resolveSessionRunPriority(requestData.clientRequestId),
      ...(isTeamExecutionRun ? { pool: 'team' as const } : {}),
      // 登记会话 id：排队期间 `/status` 靠它精确区分「在等槽位」与「刚启动」，
      // 否则前端只能显示「运行中但无输出」，用户无法分辨卡死还是排队。
      sessionId: input.sessionId,
      // 并发上限来自用户数据库设置（每次判定重读，页面保存后立即生效）。
      resolveLimit: resolveRunConcurrencyLimit,
    });
    if (acquiredRunSlot === null) {
      // 队列满：不排队、直接拒绝。继续排队只会让内存与延迟无界增长，而用户
      // 至少能立刻知道「现在忙」而不是无限等待。
      const concurrency = readSessionRunConcurrencySnapshot(
        resolveSessionRunConcurrencyLimitForUser(input.user.sub),
        resolveTeamRunConcurrencyLimitForUser(input.user.sub),
      );
      const active = isTeamExecutionRun ? concurrency.teamActive : concurrency.active;
      const limit = isTeamExecutionRun ? concurrency.teamLimit : concurrency.limit;
      const queued =
        concurrency.queuedInteractive + concurrency.queuedBackground + concurrency.queuedTeam;
      wl.flush(ctx, 429);
      input.writeChunk(
        createStreamErrorChunk(
          'SESSION_CONCURRENCY_QUEUE_FULL',
          `当前并发已满（运行中 ${active}/${limit}，排队 ${queued}），请稍后重试。`,
          runId,
        ),
      );
      return finishReservation({
        statusCode: 429,
        errorSummary: '并发队列已满（SESSION_CONCURRENCY_QUEUE_FULL）',
      });
    }
    runSlot = acquiredRunSlot;
  }

  // 用户**真实**交互重置「连续自动唤醒」计数；网关内部请求（唤醒、回流、handoff 等）不重置，
  // 否则唤醒自身会把计数清零，上限永远触发不了。判定与标题守卫共用同一内部键注册表。
  //
  // 这两步是纯记账：失败不应连带丢掉整轮对话。更重要的是它们发生在「取锁之后、
  // `execution` 建立之前」的同步窗口里——此处同步 SQLite 异常若逃逸，会绕过
  // handleStreamRequest 末尾 `finally { clearReservation() }` 的释放点，把该会话的
  // 单飞锁滞留到 TTL（后续请求恒定 409 SESSION_ALREADY_RUNNING）。与运行时线程
  // 心跳（见下方 heartbeat 定时器）保持同一隔离口径：记录并继续。两步各自隔离，
  // 一步失败不会跳过另一步。
  // 用户真实发言 → 解除「已停止」抑制，后续子代理完成可以再唤醒本会话。
  //
  // 判定**独立**于下面的 `isGatewayInternalRequestKey`：后者把 `team-inbound:user_input:`
  // 归为网关内部键（它确实是网关兜底生成的），但那正是「用户正在团队会话里打字」。
  // 用错谓词不会导致少唤醒一次，而是让抑制**永久生效**（用户停过会话、再发言，
  // 之后子代理完成再也不唤醒它，直到进程重启）。收口在 `shouldClearStopOnRequest`。
  if (shouldClearStopOnRequest(requestData.clientRequestId)) {
    clearSessionStoppedByUser({ sessionId: input.sessionId, userId: input.user.sub });
  }
  if (!isGatewayInternalRequestKey(requestData.clientRequestId)) {
    try {
      noteManualSessionInteraction({ sessionId: input.sessionId, userId: input.user.sub });
    } catch (error) {
      logGatewayWarn(
        '[stream] noteManualSessionInteraction failed',
        error instanceof Error ? error.message : String(error),
      );
    }
    try {
      completeConsumedBackgroundJobs({ sessionId: input.sessionId, userId: input.user.sub });
    } catch (error) {
      logGatewayWarn(
        '[stream] completeConsumedBackgroundJobs failed',
        error instanceof Error ? error.message : String(error),
      );
    }
    try {
      noteManualSessionInteractionForComposerQueue({
        sessionId: input.sessionId,
        userId: input.user.sub,
      });
    } catch (error) {
      logGatewayWarn(
        '[stream] noteManualSessionInteractionForComposerQueue failed',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  // ── P0：@bot 绑定（必须在 resolveStreamModelRoute 之前完成） ─────────────
  // 团队会话本轮忽略 @bot（D-03）；普通会话显式 mentionBotIds 或文本 @name 命中时，
  // 先鉴权再写 metadata.botPersona / agentId / providerId，让本轮模型路由直接使用 bot 配置。
  const botMetadata = parseSessionMetadataJson(input.sessionContext.metadataJson);
  const isTeamSession =
    Boolean(input.sessionContext.roleLayer) ||
    (typeof botMetadata['teamParentSessionId'] === 'string' &&
      botMetadata['teamParentSessionId'].trim().length > 0) ||
    (typeof botMetadata['roleLayer'] === 'string' && botMetadata['roleLayer'].trim().length > 0);
  // 渠道 / cron 会话的 Bot 路由由各自入口管理（channels/router.ts / cron prompt），
  // 这里不允许通过 @mention 改绑 Bot——否则会绕过渠道触发器配置与成员 ACL。
  const botMentionAllowed = !isTeamSession && !isSourceManagedSessionMetadata(botMetadata);
  // 无 @ 且无显式 mentionBotIds 时跳过查询，避免每条普通消息都扫一遍 bots 表。
  const hasBotMentionHint =
    (requestData.mentionBotIds?.length ?? 0) > 0 || requestData.message.includes('@');
  if (botMentionAllowed && hasBotMentionHint) {
    const sessionUserId = input.user.sub;
    const activeOwnedBots = listBots(sessionUserId).filter((bot) => bot.status === 'active');
    const requestedBotIds: string[] = [];
    const pushBotId = (id: string): void => {
      if (!requestedBotIds.includes(id)) requestedBotIds.push(id);
    };
    for (const id of requestData.mentionBotIds ?? []) {
      pushBotId(id);
    }
    for (const id of parseBotMentions(requestData.message, activeOwnedBots)) {
      pushBotId(id);
    }
    const matchedBots = requestedBotIds
      .map((id) => activeOwnedBots.find((bot) => bot.id === id))
      .filter((bot): bot is BotRecord => bot !== undefined);
    // 显式 mentionBotIds（前端选择）若命中不到 active 的自有 Bot，明确拒绝而不是静默退回普通对话。
    const unresolvedMentionId = (requestData.mentionBotIds ?? []).find(
      (id) => !activeOwnedBots.some((bot) => bot.id === id),
    );
    if (unresolvedMentionId) {
      input.writeChunk(
        createStreamErrorChunk(
          'bot_unavailable',
          '所选 Bot 不存在或已停用，请刷新后重试。',
          runId,
          undefined,
          requestData.clientRequestId,
        ),
      );
      wl.flush(ctx, 404);
      return finishReservation({
        statusCode: 404,
        errorSummary: `Bot 不存在或已停用（bot_unavailable）：${unresolvedMentionId}`,
        errorCode: 'bot_unavailable',
      });
    }
    if (matchedBots.length > 1) {
      input.writeChunk(
        createStreamErrorChunk(
          'bot_mention_multiple',
          '一条消息只能 @ 一个 Bot，请分开提及。',
          runId,
          undefined,
          requestData.clientRequestId,
        ),
      );
      wl.flush(ctx, 400);
      return finishReservation({
        statusCode: 400,
        errorSummary: '一次提及多个 Bot（bot_mention_multiple）',
        errorCode: 'bot_mention_multiple',
      });
    }
    const boundBotId = typeof botMetadata['botId'] === 'string' ? botMetadata['botId'].trim() : '';
    if (matchedBots.length === 1 && boundBotId.length > 0 && matchedBots[0]?.id !== boundBotId) {
      input.writeChunk(
        createStreamErrorChunk(
          'bot_mention_conflict',
          '当前会话已绑定其他 Bot，请新建会话后再 @ 该 Bot。',
          runId,
          undefined,
          requestData.clientRequestId,
        ),
      );
      wl.flush(ctx, 409);
      return finishReservation({
        statusCode: 409,
        errorSummary: '会话已绑定其他 Bot（bot_mention_conflict）',
        errorCode: 'bot_mention_conflict',
      });
    }
    if (matchedBots.length > 0) {
      // 先全部鉴权，避免多个 bot 时部分绑定后中途拒绝。
      for (const bot of matchedBots) {
        const auth = authorizeBotAsk({
          bot,
          actor: { userId: sessionUserId, platformUserId: sessionUserId, senderName: '' },
        });
        if (!auth.allowed) {
          logBotAudit({
            action: 'bot_denied',
            botId: bot.id,
            ownerUserId: sessionUserId,
            sessionId: input.sessionId,
            summary: `拒绝在会话中 @ 触发 Bot「${bot.name}」`,
            detail: 'source=web-mention',
            actorUserId: sessionUserId,
          });
          input.writeChunk(
            createStreamErrorChunk(
              'bot_denied',
              `当前用户无权使用 Bot「${bot.name}」（${auth.reason}）。`,
              runId,
              undefined,
              requestData.clientRequestId,
            ),
          );
          wl.flush(ctx, 403);
          return finishReservation({
            statusCode: 403,
            errorSummary: `Bot 使用被拒绝（bot_denied）：${bot.name}`,
            errorCode: 'bot_denied',
          });
        }
      }
      for (const bot of matchedBots) {
        bindBotToSession({ bot, sessionId: input.sessionId, userId: sessionUserId });
        logBotAudit({
          action: 'bot_ask',
          botId: bot.id,
          ownerUserId: sessionUserId,
          sessionId: input.sessionId,
          summary: `会话中 @ 触发 Bot「${bot.name}」`,
          detail: 'source=web-mention',
          actorUserId: sessionUserId,
        });
      }
      // 绑定写库后刷新本轮上下文，让 resolveStreamModelRoute 读到 bot 的 agentId / providerId 与人设。
      const refreshedContext = loadSessionContext(input.sessionId, sessionUserId);
      if (refreshedContext) {
        input.sessionContext.metadataJson = refreshedContext.metadataJson;
      }
    }
  }
  const userVisibleMessage = resolveStreamUserVisibleMessage({
    displayMessage: requestData.displayMessage,
    requestMessage: requestData.message,
    teamResumeRootSessionId: input.teamResumeRootSessionId,
  });
  const stepRoute = wl.start('stream.model-resolve');
  let route: Awaited<ReturnType<typeof resolveStreamModelRoute>> | undefined;
  try {
    route = await resolveStreamModelRoute({
      metadataJson: input.sessionContext.metadataJson,
      requestData,
      roleLayer: input.sessionContext.roleLayer,
      userId: input.user.sub,
    });
    // 统一解析生效档位：team 权威绑定 > 请求显式值 > 会话 metadata 回退。
    // 回退是「唤醒轮（`continueSessionFromHistory`，空 requestData）与正常轮
    // 前缀一致」的前提——否则 stable system 段的 `thinkingLanguagePrompt` 槽位
    // 会在两轮之间翻转，整段历史 prompt-cache 被反复打断。
    const sessionSelection = parseSessionProviderSelection(input.sessionContext.metadataJson);
    const hasAuthoritativeTeamModel =
      (isTeamRoleLayer(input.sessionContext.roleLayer) ||
        hasTeamDefinition(input.sessionContext.metadataJson)) &&
      Boolean(sessionSelection.providerId && sessionSelection.modelId);
    const sessionThinking = resolveEffectiveThinkingSelection({
      ...(requestData.thinkingEnabled !== undefined
        ? { requestDataThinkingEnabled: requestData.thinkingEnabled }
        : {}),
      ...(requestData.reasoningEffort !== undefined
        ? { requestDataReasoningEffort: requestData.reasoningEffort }
        : {}),
      ...(sessionSelection.thinkingEnabled !== undefined
        ? { sessionThinkingEnabled: sessionSelection.thinkingEnabled }
        : {}),
      ...(sessionSelection.reasoningEffort !== undefined
        ? { sessionReasoningEffort: sessionSelection.reasoningEffort }
        : {}),
      hasAuthoritativeTeamModel,
    });
    // 第 4 级兜底：用户默认思考。通道（Telegram/Discord/飞书/钉钉/Slack）与定时任务
    // 由网关自己构造 requestData，不带 thinking 字段，新建的执行会话 metadata 里
    // 也没有该键——缺了这一层，这些轮次的 thinkingConfig 恒为 undefined，
    // `buildProviderOptions` 拿到 undefined 就直接返回，上游思考永远收不到。
    // 用户关闭默认思考时该层返回显式 `false`（而非留空），否则上游会回到自己的
    // 默认行为（DeepSeek / Gemini 2.5 默认开启思考），出现「设置关了仍在思考」。
    // 该层**不写回会话 metadata**（见 withUserDefaultThinkingFallback 注释）。
    // Web 正常轮两级都已表态，只有通道 / cron / 唤醒这类轮次才需要多读一次库。
    const needsDefaultThinkingFallback =
      sessionThinking.thinkingEnabled === undefined ||
      sessionThinking.reasoningEffort === undefined;
    const effectiveThinking = needsDefaultThinkingFallback
      ? withUserDefaultThinkingFallback(
          sessionThinking,
          resolveUserDefaultThinkingForChat(input.user.sub),
        )
      : sessionThinking;
    if (effectiveThinking.thinkingEnabled !== undefined) {
      requestData.thinkingEnabled = effectiveThinking.thinkingEnabled;
    }
    if (effectiveThinking.reasoningEffort !== undefined) {
      requestData.reasoningEffort =
        effectiveThinking.reasoningEffort as StreamRequest['reasoningEffort'];
    }
    // 正常用户轮把解析结果按会话持久化（唤醒轮只读不写）：后续唤醒 / 自动续跑
    // 才能解析出与正常轮一致的模型与档位。`'default'` 占位模型不落库。
    // 注意用的是 `sessionThinking`（兜底前），避免把用户默认值固化成会话档位。
    if (!input.continueFromHistory) {
      persistSessionRouteSelection(input.sessionId, input.user.sub, {
        ...(route.model && route.model !== 'default' ? { modelId: route.model } : {}),
        ...(route.providerId ? { providerId: route.providerId } : {}),
        ...(sessionThinking.thinkingEnabled !== undefined
          ? { thinkingEnabled: sessionThinking.thinkingEnabled }
          : {}),
        ...(sessionThinking.reasoningEffort !== undefined
          ? { reasoningEffort: sessionThinking.reasoningEffort }
          : {}),
      });
    }
    wl.succeed(stepRoute, undefined, {
      downgradeReason: route.downgradeReason ?? 'none',
      effectiveAgentId: route.effectiveAgentId ?? 'none',
      model: route.model,
      requestedAgentId: route.requestedAgentId ?? 'none',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    wl.fail(stepRoute, message);
    writeAuditLog({
      sessionId: input.sessionId,
      category: 'route',
      sourceName: 'MODEL_RESOLVE',
      requestId: requestData.clientRequestId,
      input: { agentId: requestData.agentId },
      output: { message, code: 'MODEL_RESOLVE' },
    });
    if (error instanceof TeamModelBindingUnavailableError) {
      input.writeChunk(createStreamErrorChunk(error.code, message, runId));
      wl.flush(ctx, 409);
      return finishReservation({ statusCode: 409, errorSummary: `模型绑定不可用：${message}` });
    }
    wl.flush(ctx, 500);
    return failReservation(error);
  }
  if (!route) {
    return failReservation(new Error('resolved stream route missing'));
  }

  // PR-D-Plugin: notify `chat.message` plugins that a new user
  // message is being processed. This is the earliest point at which
  // we know both the resolved model and the user's message text;
  // matches opencode's `chat.message` hook
  // (`@/temp/opencode/packages/plugin/src/index.ts:115-130`).
  //
  // The output object is currently advisory — plugins read but should
  // not rely on mutations being honoured. (Future revisions may let
  // plugins rewrite `parts` to inject system context; this MVP keeps
  // the contract narrow because the surrounding stream pipeline
  // doesn't re-read `requestData.message` after this point.)
  // 从既有历史继续（唤醒）时不存在「用户刚发出的消息」，不派发用户消息插件事件。
  if (!input.continueFromHistory) {
    try {
      await dispatchChatMessage(
        {
          sessionID: input.sessionId,
          modelId: route.model,
          messageID: requestData.clientRequestId,
        },
        {
          message: { role: 'user', content: userVisibleMessage },
          parts: [],
        },
      );
    } catch (error) {
      return failReservation(error);
    }
    // 用户级 `UserPromptSubmit`：与上面的插件事件同一判据（唤醒不算用户提交）。
    // 放在 try 之外——插件事件失败不该让「用户提交过」这个事实丢失。
    // fire-and-forget：它挂起轮之前，一条卡住的脚本不能让用户按了 Enter 没反应。
    dispatchUserPromptSubmitHook({
      sessionId: input.sessionId,
      prompt: userVisibleMessage,
    });
  }

  const workspacePath = resolveSessionWorkspacePath({
    metadataJson: input.sessionContext.metadataJson,
    sessionId: input.sessionId,
    userId: input.user.sub,
  });
  const workspaceContextPromise = (async () => {
    // 会话级冻结（对齐参考库 instructions 基线语义）：避免工作区内容变化（新增
    // 根级文件 / 编辑 AGENTS.md 等）打断 stable system 前缀的 prompt-cache。
    // 回退开关：OPENAWORK_DISABLE_WORKSPACE_CTX_FREEZE=1。
    return resolveFrozenWorkspaceContext({
      sessionId: input.sessionId,
      userId: input.user.sub,
      workspacePath,
      build: () =>
        buildWorkspaceContext(input.sessionContext.metadataJson, {
          sessionId: input.sessionId,
          userId: input.user.sub,
        }),
    });
  })();
  const interactionModes = await resolveStreamInteractionModes({
    metadataJson: input.sessionContext.metadataJson,
    requestData,
    userId: input.user.sub,
    sessionId: input.sessionId,
  });
  const sessionMeta = parseSessionMetadataJson(input.sessionContext.metadataJson);
  const runtimePolicy = resolveSessionRuntimePolicy(sessionMeta);
  // 首 token 前的同步准备工作可能包含数 ms 到数十 ms 的 CPU / 同步 SQLite 写，
  // 在并发写抢锁时还会被 busy_timeout 放大。单独计时以便在网关日志里直接归因，
  // 避免只能靠客户端的「首token」总指标去猜。
  const stepPrepare = wl.start('stream.prepare-sync');
  // 提示词 / 上下文组装（companion、能力目录、关键词检测、start-work、命令模板、
  // LSP / 对话模式 / YOLO 模式提示词、websearch 开关、动态工作区工具加载）。
  // 组装细节见 `stream-prompt-assembly.ts`；`dynamicToolDefsPromise` 在返回前已启动。
  let assembledPromptContext: AssembledStreamPromptContext;
  try {
    assembledPromptContext = await assembleStreamPromptContext({
      interactionModes,
      requestData,
      route,
      runtimePolicy,
      sessionContext: input.sessionContext,
      sessionId: input.sessionId,
      user: input.user,
      userVisibleMessage,
      workspacePath,
      workflow: {
        failPrepare: (reason) => {
          wl.fail(stepPrepare, reason);
        },
      },
    });
  } catch (error) {
    return failReservation(error);
  }
  const {
    capabilityContext,
    commandContext,
    companionPrompt,
    dialogueModePrompt,
    dynamicToolDefsPromise,
    dynamicAgentPrompt,
    injectedPrompt,
    startWorkContext,
    webSearchEnabled,
    workspaceRootForStartWork,
    yoloModePrompt,
  } = assembledPromptContext;

  clearStaleReplayRequestArtifacts({
    clientRequestId: requestData.clientRequestId,
    sessionId: input.sessionId,
    userId: input.user.sub,
  });

  const replayStopReason = replayPersistedAssistantResponse({
    clientRequestId: requestData.clientRequestId,
    runId,
    sessionId: input.sessionId,
    userId: input.user.sub,
    writeChunk: input.writeChunk,
    afterSeq: requestData.afterSeq,
  });
  if (replayStopReason) {
    wl.flush(ctx, 200);
    return finishReservation({ statusCode: 200, stopReason: replayStopReason });
  }

  const inlineImages =
    !input.continueFromHistory && !input.teamResumeRootSessionId
      ? requestData.inputParts?.filter((part) => /^data:/i.test(part.imageUrl?.trim() ?? ''))
      : undefined;
  if (inlineImages?.length) {
    let validImages: boolean;
    try {
      validImages = await validateInlineInputImages(inlineImages, abortController.signal);
    } catch (error) {
      return failReservation(error);
    }
    if (!validImages) {
      input.writeChunk(
        createStreamErrorChunk(
          'INVALID_IMAGE',
          '图片无法读取，请重新上传后重试。',
          runId,
          undefined,
          requestData.clientRequestId,
        ),
      );
      wl.flush(ctx, 400);
      return finishReservation({ statusCode: 400, errorSummary: '图片无法读取（INVALID_IMAGE）' });
    }
  }

  // 会话挂着未消解的待审批 / 待回答时，**新的用户轮不得开跑**。
  //
  // 修复前这里没有任何门禁：`paused` 只是一个持久化状态，网关照样写用户消息、调模型。
  // 于是「提问卡还在等回答」（前端继续渲染 pending 面板）与「助手已经继续往下执行」同时
  // 发生——用户看到的就是「没等我回答就跑了」，而那条提问直到 TTL 或用户点选才消失。
  //
  // 交互未消解时新消息应当留在待发队列里（客户端在 `paused` 时把 Enter / 发送键改成入队
  // 并落库），由交互消解后的回合收尾触发 drain（`scheduleComposerQueueAutoRun`）。这里
  // 兜住**绕过客户端的入口**（其它端 / 脚本 / 内部调用），保证「未回答 = 不执行」这条
  // 不变量不依赖客户端行为。
  //
  // 位置刻意在重放之后：客户端重连时带同一 `clientRequestId` 请求重放，期望拿到已落库的
  // 收尾事件（其中就可能包含促成这次暂停的 `done: tool_permission`），不能因为会话正停
  // 在那里就把重放打回 409。
  //
  // 续跑不受影响：答复 / 批准在进入本函数之前已把对应交互置为终态，此判定为 false；只有
  // **还有别的** pending 时才继续暂停（与 `stream-runtime.ts` 的续跑口径一致）。
  if (hasPendingSessionInteraction(input.sessionId)) {
    logGatewayWarn('[stream] 待交互未消解，拒绝开新轮', {
      sessionId: input.sessionId,
      clientRequestId: requestData.clientRequestId,
      transport: input.transport,
    });
    writeAuditLog({
      sessionId: input.sessionId,
      category: 'route',
      sourceName: 'SESSION_PENDING_INTERACTION',
      requestId: requestData.clientRequestId,
      output: {
        message: STREAM_ERROR_MESSAGES.sessionPendingInteraction,
        code: 'SESSION_PENDING_INTERACTION',
      },
    });
    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'paused',
      userId: input.user.sub,
    });
    input.writeChunk(
      createStreamErrorChunk(
        'SESSION_PENDING_INTERACTION',
        STREAM_ERROR_MESSAGES.sessionPendingInteraction,
        runId,
      ),
    );
    wl.flush(ctx, 409);
    return finishReservation({
      statusCode: 409,
      stopReason: 'tool_permission',
      errorSummary: STREAM_ERROR_MESSAGES.sessionPendingInteraction,
      errorCode: 'SESSION_PENDING_INTERACTION',
    });
  }

  if (
    getAnyInFlightStreamRequestForSession({
      excludeClientRequestId: requestData.clientRequestId,
      sessionId: input.sessionId,
      userId: input.user.sub,
    })
  ) {
    wl.flush(ctx, 409);
    writeAuditLog({
      sessionId: input.sessionId,
      category: 'route',
      sourceName: 'SESSION_CONFLICT',
      requestId: requestData.clientRequestId,
      output: {
        message: STREAM_ERROR_MESSAGES.sessionAlreadyRunning,
        code: 'SESSION_ALREADY_RUNNING',
      },
    });
    input.writeChunk(
      createStreamErrorChunk(
        'SESSION_ALREADY_RUNNING',
        STREAM_ERROR_MESSAGES.sessionAlreadyRunning,
        runId,
      ),
    );
    return finishReservation({
      statusCode: 409,
      errorSummary: '会话已有其他请求运行中（SESSION_ALREADY_RUNNING）',
    });
  }

  // 本轮已拿到单飞锁且确认无其他 in-flight 请求：清掉此前残留的 cancel/pause/resume
  // 控制信号。它们属于**上一轮**执行（写入时该轮已结束或者从未真正开始），如果留到
  // 本轮回合边界，`checkTeamControlSignals` 会在首个 round 就把这一轮取消（done
  // cancelled），team 页面表现为「发消息后完全看不见流式输出」。
  // 只在此处清理是安全的：同一会话此刻不存在别的执行体，用户对**本轮**发出的停止走
  // stop-active / abort，而不是往库里写旧控制信号。
  try {
    const discarded = discardPendingControlSignals({
      toSessionId: input.sessionId,
      // 留 5 秒宽限：本轮刚发出前用户显式写入的取消 / 暂停仍应生效，只有更早的
      // 残留控制信号才属于上一轮。
      beforeMs: Date.now() - 5_000,
    });
    if (discarded > 0) {
      logGatewayWarn(`[stream] 清理陈旧团队控制信号 ${discarded} 条（session=${input.sessionId}）`);
    }
  } catch (error) {
    logGatewayWarn(
      '[stream] 清理陈旧团队控制信号失败（不阻塞本轮执行）：',
      error instanceof Error ? error.message : String(error),
    );
  }

  const eventSequence = { value: 1 };
  const taskRuntimeGuardContext = createTaskRuntimeGuardContext(input.sessionContext.metadataJson);
  // Tracks events emitted by this stream's own emitChunk so the
  // session-run-events subscription below can skip its own broadcasts
  // (which already wrote to the WS/SSE client directly) without echoing
  // them back as duplicates. WeakSet keeps the bookkeeping garbage-collected
  // automatically once the chunk leaves scope.
  const selfEmittedRunEvents = new WeakSet<object>();
  const emitChunk = (chunk: RunEvent) => {
    selfEmittedRunEvents.add(chunk);
    // Streamed deltas are queued and flushed in batches (see
    // session-run-events.ts): a token burst becomes one transaction instead of
    // one commit per chunk. `seq` is reserved synchronously at enqueue time,
    // so the cursor handed to the client matches the row it will persist as.
    // Non-delta events (bookends, tool results, ...) flush the queue first and
    // persist synchronously, keeping occurrence order == seq order. Subscribers
    // (e.g. /stream/attach) get their broadcast at flush time, after
    // persistence — the same contract the old publishSessionRunEvent call had.
    const { seq } = queueSessionRunEvent(input.sessionId, chunk, {
      clientRequestId: requestData.clientRequestId,
    });
    input.writeChunk({
      ...chunk,
      ...(seq === null
        ? {}
        : {
            cursor: {
              clientRequestId: requestData.clientRequestId,
              seq,
            },
          }),
    });
  };
  emitChunk(
    createStreamUpstreamRouteChunk(route, runId, eventSequence, requestData.clientRequestId),
  );
  const execution: Promise<HandleStreamResult> = (async () => {
    let workspaceCtx: Awaited<ReturnType<typeof buildWorkspaceContext>>;
    try {
      workspaceCtx = await workspaceContextPromise;
    } catch (error) {
      wl.fail(stepPrepare, 'workspace 上下文构建失败');
      return failReservation(error);
    }
    let shouldKeepPausedState = false;
    const runtimeThreadStartedAt = Date.now();
    // 新一轮开始：清掉上一轮的终态结果（失败标识不该跟着用户的重试一起留着）。
    // **顺序不可颠倒**：下面的 `setPersistedSessionStateStatus` 广播时会读
    // `last_turn_status` 一并下发，先清 outcome 才能让「running + 无终态」同帧发出。
    markSessionTurnOutcome({ outcome: null, sessionId: input.sessionId, userId: input.user.sub });
    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'running',
      userId: input.user.sub,
    });
    upsertSessionRuntimeThread({
      clientRequestId: requestData.clientRequestId,
      heartbeatAtMs: runtimeThreadStartedAt,
      sessionId: input.sessionId,
      startedAtMs: runtimeThreadStartedAt,
      userId: input.user.sub,
    });
    const runtimeThreadHeartbeat = setInterval(() => {
      // Best-effort liveness ping; isolate transient SQLite errors so they
      // don't escape the timer callback as an uncaught exception.
      try {
        touchSessionRuntimeThread({
          clientRequestId: requestData.clientRequestId,
          sessionId: input.sessionId,
          userId: input.user.sub,
        });
        // 长回合里 `updated_at` 可能一直停在起流时刻（没有状态 / 元数据写入），
        // 让列表里的「活跃时间」与排序持续失真。这里按 60s 阈值补一次（未落后时不写，
        // 也不会 bump revision —— 见 `SESSION_ACTIVITY_HEARTBEAT_MAX_STALE_MS`）。
        touchRunningSessionActivity({
          sessionId: input.sessionId,
          userId: input.user.sub,
        });
      } catch (err) {
        logGatewayWarn(
          '[stream] runtime-thread heartbeat failed',
          err instanceof Error ? err.message : String(err),
        );
      }
    }, SESSION_RUNTIME_THREAD_HEARTBEAT_MS);
    const unsubscribeSessionEvents = subscribeSessionRunEvents(input.sessionId, (event, meta) => {
      // Skip events this stream's emitChunk already wrote — those reach the
      // primary WS/SSE client through input.writeChunk() inside emitChunk and
      // are broadcast on this same channel only so the attach endpoint can
      // mirror them to reconnected clients. Without this guard we'd duplicate
      // every live chunk on the original transport.
      if (selfEmittedRunEvents.has(event)) {
        return;
      }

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
          userId: input.user.sub,
        });
      }

      if (hasPersistedRunEvent(event)) {
        input.writeChunk({
          ...event,
          ...(meta?.seq === undefined
            ? {}
            : {
                cursor: {
                  clientRequestId: requestData.clientRequestId,
                  seq: meta.seq,
                },
              }),
        });
        return;
      }
      emitChunk(event);
    });

    try {
      if (abortController.signal.aborted) {
        throw createAbortError();
      }

      input.onStarted?.();

      // 受理确认：客户端在发送瞬间渲染的「已收到」只是乐观渲染，这一条才是服务端凭据。
      //
      // 直接走 `input.writeChunk`（传输层）而**不是** `emitChunk`：后者会 INSERT 进
      // `session_run_events` 并广播给 attach 订阅者，于是「已受理」会被重连回放——一个
      // 若干秒前的受理确认重放出来，客户端只会误判成新的一轮刚刚开始。
      // `createRunAcceptedEvent` 是该事件的唯一构造入口。
      //
      // 位置选在此处而不是更早：单飞锁已持有、模型路由已确定，此刻的确认不会在半路被
      // 拒绝（`SESSION_ALREADY_RUNNING` 那条路径已在更早处 return）。
      //
      // 形状由 `stream-sse-encoder` 的工厂统一，**不要在这里手写对象**——同一个事件
      // 曾经被写成两份，改一处漏一处。该工厂已被 `stream-layered-refactor-simple.test.ts`
      // 覆盖；它也刻意不占用 `eventSequence`，避免让不入库的事件在
      // `session_run_events.seq` 上留下无法解释的跳号。
      input.writeChunk(
        createRunAcceptedEvent({
          runId,
          requestId: requestData.clientRequestId,
        }),
      );

      // Reset doom loop history at the start of each new user message stream
      resetDoomLoopHistory(input.sessionId);

      // 用户长期记忆块：在写用户消息时就一并快照。
      // 挂到用户消息而非 system 尾段——记忆会被自动提取/管理工具更新，挂在
      // system 尾段会让「system + 全部历史」的 prompt-cache 前缀整段失效。
      const memoryBlock = buildMemoryBlockForSession(
        input.user.sub,
        input.sessionContext.metadataJson,
      );

      /**
       * 本回合写入用户消息的合成上下文（`<system-reminder>` 段）。
       *
       * 抽成变量是因为它有**两个**落库点：回合开始时的用户消息，以及待发队列
       * 「立刻发送」在工具边界插入的那条消息。两处必须写同一份内容——否则插入的
       * 消息在写库时不带 envelope，而 `injectSyntheticRequestContextUnified` 会在
       * 后续轮次把 envelope 内存里补到它身上，等下一轮用户再发言时又消失，
       * 该消息之后的缓存前缀随之反复失效。
       */
      const turnSyntheticContext = {
        injectedPrompt,
        memoryBlock,
        companionPrompt,
      };

      // 唤醒请求不落用户轮：输入（合成通知）已在历史中，且对模型表现为 user 轮。
      if (!input.continueFromHistory) {
        const stepPersistUser = wl.start('stream.persist-user-message');
        persistStreamUserMessage({
          content: buildStreamUserContent({
            inputParts: input.teamResumeRootSessionId ? undefined : requestData.inputParts,
            message: userVisibleMessage,
          }),
          clientRequestId: requestData.clientRequestId,
          displayMessage: input.teamResumeRootSessionId ? undefined : requestData.displayMessage,
          message: userVisibleMessage,
          sessionId: input.sessionId,
          userId: input.user.sub,
          route,
          // Persist the per-request synthetic block as part of the user
          // message so subsequent turns see byte-identical bytes for it
          // (Anthropic / OpenAI prompt-cache prefix stability — was the
          // root cause of the websearch low-cache-hit bug, mirrors
          // opencode's `insertReminders` → `sessions.updatePart()` flow).
          syntheticContext: turnSyntheticContext,
        });
        wl.succeed(stepPersistUser);

        // 用户轮必须进入 run event 日志（落库 + 广播给 attach 订阅者）。
        //
        // 缺口现场：这条路径原先只写 `message_v2`、**不产生任何 run event**，于是另一个
        // 已经打开同一会话的端（另一个标签页 / 桌面端与 Web 端并存）attach 重放里根本没有
        // 这条提问 —— 它只能看到「一句没人问过的回复凭空长出来」。刷新之所以正常，是因为
        // 刷新走 `/recovery` 快照；丢的恰好是实时性。
        //
        // 用 `queueSessionRunEvent` 而**不是** `emitChunk`：后者会同时 `input.writeChunk`
        // 写给本连接，而发起端在发送瞬间已经用本地有序 id 乐观插入过气泡
        // （`start-standard-chat-stream.ts` 的 `makeOrderedMessageId()`），两个 id 必然
        // 不同，`applyStreamUserMessage` 的精确 id 去重挡不住，会追加成第二条气泡。
        // 因此这里只做「落库 + 广播」，发起端行为零变化、旁观端照常收到。
        //
        // `messageId` 必须是 `message_v2` 主键（客户端按它去重）。`persistStreamUserMessage`
        // 的返回值是**用户可见文本**而不是主键，所以这里按请求 id 回查落库行。
        // 落库失败会在上面抛错并走错误分支，因此下面的 emit 只在成功路径上执行。
        const persistedUserMessage = getSessionMessageByRequestId({
          clientRequestId: requestData.clientRequestId,
          role: 'user',
          sessionId: input.sessionId,
          userId: input.user.sub,
        });
        if (persistedUserMessage) {
          // 本回合**自己**订阅了 `subscribeSessionRunEvents`（用于把别处产生的事件转发给
          // 本连接），所以必须先把这条事件登记进 `selfEmittedRunEvents` —— 那是该订阅用来
          // 跳过「本连接已经写过的事件」的既有机制。漏登记等于绕过它，发起端照样会收到
          // 重复气泡（这正是本次改动首版实测到的失败）。
          const userInputFile = (() => {
            for (const part of persistedUserMessage.message.content) {
              if (part.type !== 'text' || part.synthetic === true) continue;
              const meta = readUserInputFileMeta(part.metadata);
              if (meta) return meta;
            }
            return undefined;
          })();
          const userMessageEvent: RunEvent = {
            type: 'user_message',
            messageId: persistedUserMessage.message.id,
            text: userVisibleMessage,
            ...(userInputFile ? { userInputFile } : {}),
          };
          selfEmittedRunEvents.add(userMessageEvent);
          queueSessionRunEvent(input.sessionId, userMessageEvent, {
            clientRequestId: requestData.clientRequestId,
          });
          // 长输入被自动落盘时，发起端的乐观气泡（`start-standard-chat-stream`）此刻还只有
          // 原文：把同一条 user_message 事件也写给本连接，客户端按
          // `applyStreamUserMessage` 的「认领」分支把气泡升级成文件索引卡（id 换成落库主键、
          // 挂上 userInputFile）。不带 userInputFile 的普通消息不写 —— 避免触碰既有的
          // 「发起端乐观气泡 + 广播事件」去重约定。
          if (userInputFile) {
            input.writeChunk(userMessageEvent);
          }
        } else {
          // 落库成功却查不到（内容被过滤为空等极端情形）：宁可少一条广播，也不要
          // 用一个假 id 广播 —— 客户端会据此插出一条永远对不上快照的气泡。
          logGatewayWarn('用户消息已落库但回查不到主键，跳过 user_message 广播', {
            clientRequestId: requestData.clientRequestId,
            sessionId: input.sessionId,
          });
        }
      }

      // Dynamic tool loading: scan workspace {tool,tools}/*.{js,ts} for custom tools
      const dynamicToolDefs = await dynamicToolDefsPromise;

      // 技能上下文（effective skills + pinned 投影）与工具面组装收口在
      // `stream-round-context.ts`：`stream-runtime.ts`（审批续跑 / 后台派遣）走同一份。
      // 两条入口各写一遍就会漂移，而漂移的代价是同一个会话在相邻两次请求里拿到不同的
      // `tools` / stable system 字节 —— 上游 prompt-cache 前缀整段失效（现场：点一次
      // 「批准」之后 fresh input 暴涨），且没有任何测试会失败。
      const { effectiveSkills, pinnedSkillsPrompt } = resolveRoundSkillContext({
        userId: input.user.sub,
        sessionId: input.sessionId,
        metadataJson: input.sessionContext.metadataJson,
        sessionMeta,
        includePinnedSkillsPrompt: runtimePolicy.includePinnedSkillsPrompt,
      });

      const baseTools = filterPluginControlledToolsForUser(
        getEnabledTools(webSearchEnabled, {
          effectiveSkills,
          // Per-turn model-aware tool filter (mirrors opencode
          // `tool/registry.ts:303-315`): GPT-5 generation models get
          // `patch` and lose `edit/multi_edit/write`; other models
          // keep `edit/multi_edit/write` and lose `patch`. Falls
          // back to the legacy "expose everything" behaviour when
          // `route.model` is missing or `OPENAWORK_DISABLE_MODEL_AWARE_TOOL_FILTER=1`.
          modelId: route.model,
          includeBotTools: isBotSessionMetadata(sessionMeta),
        }),
        input.user.sub,
      );
      wl.succeed(stepPrepare, undefined, {
        toolCount: baseTools.length,
      });

      // ─── L1.2.3 toolset-gate + 内置指令注入（与 stream-runtime 共享同一实现）──────
      // 组装顺序（flat MCP 展开 → 会话 / 模式过滤 → 内置 MCP 开关 → 团队层门控
      // → deferLoading → 折叠 → allowlist）全部收敛在 `assembleStreamToolSurface`，
      // 交互入口与后台执行入口只负责提供会话事实。
      const sessionRoleLayer = resolveTeamSessionRoleLayer(input.sessionContext.roleLayer);
      const { enabledTools, visibleToolNames, flatMcpToolsEnabled, toolCatalogPrompt } =
        await assembleStreamToolSurface({
          userId: input.user.sub,
          sessionId: input.sessionId,
          metadataJson: input.sessionContext.metadataJson,
          sessionMeta,
          roleLayer: sessionRoleLayer,
          runtimePolicy,
          baseTools,
          dynamicToolDefs,
          deferToolLoading:
            route.deferToolLoading === true || sessionMeta['deferToolLoading'] === true,
        });
      const enabledToolNames = new Set(visibleToolNames);
      const lspGuidance =
        runtimePolicy.includeLspGuidance && interactionModes.dialogueMode !== undefined
          ? buildCodeIntelToolGuidance(enabledToolNames, {
              clarify: interactionModes.dialogueMode === 'clarify',
            })
          : null;
      const turnFileDiffs = new Map<string, FileDiffContent>();

      // 260515-team-phase-a · T-06：构建 7 层团队指令栈
      const teamWorkspaceIdForStack =
        typeof sessionMeta['teamWorkspaceId'] === 'string' ? sessionMeta['teamWorkspaceId'] : null;
      // 递归解析 workingDirectory：子 session 可能没有直接设置，
      // 需要通过 DB 列 team_parent_session_id 向上查找父 session 链。
      const workspaceResolutionForStack = resolveSessionWorkspaceResolution({
        metadataJson: input.sessionContext.metadataJson,
        sessionId: input.sessionId,
        userId: input.user.sub,
      });
      const workingDirectoryForStack = workspaceResolutionForStack?.path ?? null;
      const stepTeamStack = wl.start('stream.team-instruction-stack');
      // 会话级冻结（对齐 `workspaceCtx` 的基线语义）：这一段进 **stable** system 前缀，
      // 而它读的 `.agentdocs/*` / `user_memory_md` / workspace knowledge 在会话内
      // 会被自己和用户改动。不冻结就等于「每写一次记忆，整段 prompt-cache 前缀失效」。
      // ForceApply 的 cache-breaker tag 推进时快照会失效——那正是它存在的目的。
      const teamInstructionStackResult = await resolveFrozenTeamInstructionStack({
        sessionId: input.sessionId,
        userId: input.user.sub,
        workspacePath: workingDirectoryForStack,
        teamWorkspaceId: teamWorkspaceIdForStack,
        roleLayer: sessionRoleLayer,
        build: () =>
          buildTeamInstructionStack({
            userId: input.user.sub,
            workspaceRoot: workingDirectoryForStack,
            workspaceRemote: workspaceResolutionForStack?.remote === true,
            teamWorkspaceId: teamWorkspaceIdForStack,
            roleLayer: sessionRoleLayer,
          }).then((result) => result.stableBlock),
      });
      wl.succeed(stepTeamStack, undefined, {
        // 非 team 会话也在跑这一段（无 roleLayer gate），故记录是否命中快照，
        // 以便判断「为了团队栈付出了多少首 token 前的时间」。
        cached: teamInstructionStackResult.cached,
      });
      let teamInstructionStack = teamInstructionStackResult.stableBlock;
      // 动态注入「团队编制清单」+「当前可用工具清单」（与 stream-runtime 共享同一实现，
      // 保证两条执行入口产出一致）：roster 让成员动态感知上下游编制；available-tools 用本轮
      // 真正注入的 enabledToolNames 生成，避免 SOUL 写死与实际不符（漏用 MCP / 臆造工具名）。
      teamInstructionStack = appendTeamDynamicInstructionBlocks({
        stableBlock: teamInstructionStack,
        roleLayer: sessionRoleLayer,
        teamRosterManifest:
          typeof sessionMeta['teamRosterManifest'] === 'string'
            ? sessionMeta['teamRosterManifest']
            : null,
        enabledToolNames,
      });
      const teamResumePrompt = input.teamResumeRootSessionId
        ? await buildTeamResumeSystemPrompt({
            rootSessionId: input.teamResumeRootSessionId,
            userId: input.user.sub,
          })
        : null;
      const teamStatusRootSessionId =
        input.teamResumeRootSessionId ??
        resolveTeamRootSessionId({
          metadataJson: input.sessionContext.metadataJson,
          sessionId: input.sessionId,
          userId: input.user.sub,
        });
      const teamStatusPrompt = teamStatusRootSessionId
        ? await buildTeamUserFacingStatusPrompt({
            rootSessionId: teamStatusRootSessionId,
            userId: input.user.sub,
          })
        : null;
      const compactionSettingsRow = sqliteGet<{ value: string }>(
        `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`,
        [input.user.sub, COMPACTION_SETTINGS_KEY],
      );
      const compactionSettings = readCompactionSettings(
        parseStoredJson(compactionSettingsRow?.value),
      );
      let syntheticContinuationPrompt: string | undefined;
      let sessionRecoveryRetryCount = 0;
      let previousRoundUsedTools = false;
      for (let round = 1; ; round += 1) {
        const roundStartedAt = Date.now();
        // ─── 团队层「带内」取消/暂停响应（跨层反向控制信道）──────────────────
        // executor / reviewer / pm2 / reception 都走这条统一 round 循环。每个
        // round 之间检查 session_inbound_messages 里的 cancel/pause/resume：
        //   - cancel → 抛 AbortError，复用既有 abort 通道（emit done(cancelled)
        //     + 取消子流 + 置 substate=failed/cancelled）。
        //   - pause → 阻塞到 resume / cancel / 墙钟超时。
        // 普通 chat session（roleLayer 为空）零开销跳过。
        if (isTeamControlledRoleLayer(input.sessionContext.roleLayer)) {
          const control = await checkTeamControlSignals({
            sessionId: input.sessionId,
            roleLayer: input.sessionContext.roleLayer,
            signal: abortController.signal,
            round,
          });
          if (control.kind === 'cancelled') {
            console.log(
              '[STREAM_TEAM_CONTROL] session',
              input.sessionId,
              'cancelled by inbound control signal —',
              control.reason,
            );
            // 结构化留痕：跨层「带内」取消是重要的运行事件，记录到 runtime incident
            // （进而摊销写入 team_audit_logs），便于事后回溯「为什么这一层被中止」。
            // best-effort：记录失败绝不阻塞取消本身。
            try {
              const { recordTeamRuntimeIncident } =
                await import('../team/team-runtime-diagnostics-store.js');
              recordTeamRuntimeIncident({
                category: 'handoff_failure',
                code: 'stream-cancelled-by-inbound-signal',
                context: {
                  sessionId: input.sessionId,
                  roleLayer: input.sessionContext.roleLayer ?? null,
                  round,
                  reason: control.reason,
                },
                message: `团队层 stream 被带内控制信号中止：${control.reason}`,
                severity: control.reason === 'pause-timeout-exceeded' ? 'error' : 'warning',
                timestamp: Date.now(),
                userId: input.user.sub,
              });
            } catch (recordErr) {
              logGatewayWarn(
                '[STREAM_TEAM_CONTROL] record incident failed (non-blocking):',
                recordErr instanceof Error ? recordErr.message : String(recordErr),
              );
            }
            abortController.abort();
            throw createAbortError();
          }
        }
        const result = await runModelRound({
          clientRequestId: requestData.clientRequestId,
          enabledTools,
          eventSequence,
          requestData,
          round,
          route,
          runId,
          signal: abortController.signal,
          sessionContext: input.sessionContext,
          sessionId: input.sessionId,
          transport: input.transport,
          turnFileDiffs,
          userId: input.user.sub,
          wl,
          ctx,
          compactionAutoEnabled: compactionSettings.auto,
          compactionBuffer: compactionSettings.buffer,
          workspaceCtx,
          injectedPrompt,
          capabilityCatalogPrompt: capabilityContext,
          lspGuidance,
          // 工具使用纪律章节（从 bash / todo 描述迁出）：按本轮**最终可见**工具集生成，
          // 与工具面同口径；只在对应工具可用时注入 stable 段。
          toolUsageSectionsPrompt: buildToolDisciplineSections(enabledToolNames),
          dialogueModePrompt,
          // 与工具面同源：PTC 指导是否注入必须看**本轮实际生效**的模式，
          // 否则「元数据已切 coding、请求仍带 clarify」时会出现
          // 「提示要求用 run_code，工具面却没有它」的错配。
          dialogueMode: interactionModes.dialogueMode,
          yoloModePrompt,
          companionPrompt,
          dynamicAgentPrompt,
          startWorkContext,
          commandContext: commandContext?.instruction ?? null,
          pinnedSkillsPrompt,
          flatMcpToolsEnabled,
          teamInstructionStack,
          toolCatalogPrompt,
          teamResumePrompt,
          teamStatusPrompt,
          syntheticContinuationPrompt,
          memoryBlock,
          // 唤醒轮（`continueFromHistory`）不落新用户消息，最后一条 user 消息属于
          // **上一轮**。此时把合成上下文就地注入等于改写历史字节——那条消息之后的
          // prompt-cache 前缀失效，且下一轮用户再发言时注入的前缀又消失。改为在会话
          // 末尾追加一条独立的合成消息，只动尾部（尾部本来就是缓存断点）。
          appendSyntheticContextAsMessage: input.continueFromHistory === true,
          agentId: route.effectiveAgentId ?? requestData.agentId,
          ...(round === 1 || previousRoundUsedTools
            ? {
                beforeUpstreamCall: async (renderedMessageTokens, requestPrefix) => {
                  const proactiveResult = await triggerProactiveCompaction({
                    userId: input.user.sub,
                    sessionId: input.sessionId,
                    metadataJson: input.sessionContext.metadataJson,
                    clientRequestId: requestData.clientRequestId,
                    runId,
                    route,
                    compactionSettings,
                    signal: abortController.signal,
                    round,
                    lastRoundUsage: { inputTokens: renderedMessageTokens },
                    requestPrefix,
                    requestKind: 'conversation',
                  });
                  input.sessionContext.metadataJson = proactiveResult.metadataJson;
                  return proactiveResult.triggered || proactiveResult.historyChanged === true;
                },
              }
            : {}),
          writeChunk: emitChunk,
        });
        syntheticContinuationPrompt = undefined;
        previousRoundUsedTools = result.stopReason === 'tool_use';
        if (result.stopReason !== 'error') sessionRecoveryRetryCount = 0;

        if (result.usage) {
          // 采样每轮用量增量（EWMA）：自适应触发点的唯一输入来源。
          recordRoundUsageFromUsage(input.sessionId, result.usage);
          emitChunk(
            buildStreamUsageChunk({
              eventSequence,
              round,
              runId,
              usage: result.usage,
              context: {
                userId: input.user.sub,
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
            userId: input.user.sub,
          });

          // ─── Team tabs data: usage + timing events ─────────────────────
          // 只对 team session（roleLayer != null）生效，chat 端不触发。
          if (input.sessionContext.roleLayer) {
            const { publishTeamUsageEvent, publishTeamTimingEvent } =
              await import('./stream-team-events.js');
            publishTeamUsageEvent({
              userId: input.user.sub,
              sessionId: input.sessionId,
              sessionContext: input.sessionContext,
              round,
              agentId: route.effectiveAgentId ?? undefined,
              provider: route.providerType ?? undefined,
              model: route.model ?? undefined,
              clientRequestId: requestData.clientRequestId,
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
            publishTeamTimingEvent({
              userId: input.user.sub,
              sessionId: input.sessionId,
              sessionContext: input.sessionContext,
              round,
              totalMs: result.usageOccurredAt
                ? result.usageOccurredAt - roundStartedAt
                : Date.now() - roundStartedAt,
              model: route.model ?? undefined,
              provider: route.providerType ?? undefined,
              clientRequestId: requestData.clientRequestId,
            });
          }
        }

        let overflowTriggered = false;
        // Overflow compaction: detect context overflow and trigger recovery.
        // Encapsulates error parsing, Phase 2 truncation, and Phase 3 summarization.
        if (result.overflow === true) {
          const overflowResult = await triggerOverflowCompaction({
            userId: input.user.sub,
            sessionId: input.sessionId,
            metadataJson: input.sessionContext.metadataJson,
            clientRequestId: requestData.clientRequestId,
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
          input.sessionContext.metadataJson = overflowResult.metadataJson;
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
          if (result.stopReason !== 'error' && result.shouldStop) {
            const incompleteTodos = listSessionTodos(input.sessionId).filter(
              (t) => t.status !== 'completed' && t.status !== 'cancelled',
            );
            if (incompleteTodos.length > 0 && round < MAX_CONTINUATION_ROUNDS) {
              const total = incompleteTodos.length;
              syntheticContinuationPrompt = `[SYSTEM DIRECTIVE: OPENAWORK - TODO CONTINUATION]\n\nIncomplete tasks remain in your todo list. Continue working on the next pending task.\n\n- Proceed without asking for permission\n- Mark each task complete when finished\n- Do not stop until all tasks are done\n\n[Status: ${total - incompleteTodos.filter((t) => t.status === 'pending').length}/${total} completed, ${incompleteTodos.filter((t) => t.status === 'pending').length} remaining]`;
              continue;
            }
          }

          // Team executor/reviewer 无产出续接：
          // 当 executor/reviewer 在前几轮就 end_turn 但没有调用任何工具（write/read/submit_patch 等）时，
          // 注入续接 prompt 让 LLM 继续工作。这防止 LLM 只回复文字描述就结束，
          // 导致 collectExecutionCompletionEvidence 判定为"缺少 artifact 且缺少有效 assistant 总结"。
          if (
            result.stopReason !== 'error' &&
            result.shouldStop &&
            round <= 3 &&
            (input.sessionContext.roleLayer === 'executor' ||
              input.sessionContext.roleLayer === 'reviewer')
          ) {
            const assistantText = result.state?.assistantText ?? '';
            const hasToolCalls = (result.state?.toolCalls?.size ?? 0) > 0;
            // 检查是否有工具调用或产出物
            if (!hasToolCalls && assistantText.length < 200 && round <= 3) {
              syntheticContinuationPrompt = [
                '[SYSTEM DIRECTIVE: EXECUTOR CONTINUATION]',
                '',
                '你还没有完成实际工作。根据完成协议，你必须：',
                input.sessionContext.roleLayer === 'executor'
                  ? '1. 调用 read 工具读取相关文件\n2. 调用 write 或 submit_patch 工具创建/修改文件\n3. 输出实施摘要（修改了哪些文件、核心逻辑、如何验证）'
                  : '1. 调用 read 工具读取需要审查的代码\n2. 输出结构化评审摘要（通过/不通过判定、问题列表、改进建议）',
                '',
                '不要只回复文字描述，必须调用工具完成实际工作。现在请继续执行。',
              ].join('\n');
              continue;
            }
          }

          // Ralph loop continuation (oh-my-opencode ralph-loop pattern):
          // When a Ralph loop is active and the assistant stops without completing
          // the promise, inject a continuation prompt to keep iterating.
          if (result.stopReason !== 'error' && result.shouldStop) {
            const lastAssistantText = result.state?.assistantText ?? '';
            const ralphContinuation = await checkRalphLoopContinuation(
              workspaceRootForStartWork,
              lastAssistantText,
            );
            if (ralphContinuation) {
              syntheticContinuationPrompt = ralphContinuation;
              continue;
            }
          }

          // Session recovery (oh-my-opencode sessionRecovery pattern):
          // When the LLM returns a recoverable error (tool_result_missing,
          // thinking_block_order, thinking_disabled_violation), attempt to
          // fix the message structure and retry.
          if (
            result.stopReason === 'error' &&
            !result.overflow &&
            round < MAX_CONTINUATION_ROUNDS
          ) {
            const errorType = detectRecoveryErrorType(result.upstreamError);
            if (errorType) {
              let recoveryResult: RecoveryResult | null = null;
              const messages = listSessionMessagesV2({
                sessionId: input.sessionId,
                userId: input.user.sub,
              });
              if (errorType === 'tool_result_missing') {
                recoveryResult = recoverToolResultMissing(
                  input.sessionId,
                  input.user.sub,
                  requestData.clientRequestId,
                  messages,
                );
              } else if (errorType === 'thinking_disabled_violation') {
                recoveryResult = recoverThinkingDisabledViolation(
                  input.sessionId,
                  input.user.sub,
                  requestData.clientRequestId,
                );
              } else if (errorType === 'thinking_block_order') {
                recoveryResult = recoverThinkingBlockOrder(
                  input.sessionId,
                  input.user.sub,
                  requestData.clientRequestId,
                );
              }

              if (recoveryResult?.recovered) {
                console.log(
                  `[SESSION_RECOVERY] Recovered from ${errorType}: ${recoveryResult.action}, sessionId=${input.sessionId}`,
                );
                sessionRecoveryRetryCount += 1;
                await waitForSessionRecoveryRetry(
                  sessionRecoveryRetryCount,
                  abortController.signal,
                );
                syntheticContinuationPrompt = `[Session Recovery] Fixed ${errorType} error. Continuing from where we left off.`;
                continue;
              }
            }
          }

          result.publishTerminal?.();
          wl.flush(ctx, result.statusCode);
          console.log(
            '[STREAM_DONE] session',
            input.sessionId,
            'stopReason:',
            result.stopReason,
            'keepPaused:',
            shouldKeepPausedState,
          );
          if (!shouldKeepPausedState) {
            // 收尾结果：模型层返回的 error 也会走到这里（没有抛异常的那类失败）。
            // **cancelled 必须单独判**：`stream-model-round` 在部分取消场景下是
            // **正常返回** `stopReason: 'cancelled'`（不是抛 AbortError），只判 error
            // 会把它记成 `completed`——列表上就成了「正常跑完」，恰好抹掉用户停止这件事。
            // **必须写在状态广播之前**：广播会读 `last_turn_status` 一并下发，顺序反了
            // 客户端收到的就是上一拍的旧结果（重试成功后红点闪回）。
            markSessionTurnOutcome({
              outcome:
                result.stopReason === 'error'
                  ? 'error'
                  : result.stopReason === 'cancelled'
                    ? 'cancelled'
                    : 'completed',
              sessionId: input.sessionId,
              userId: input.user.sub,
            });
            setPersistedSessionStateStatus({
              sessionId: input.sessionId,
              status: 'idle',
              userId: input.user.sub,
            });
          }
          try {
            autoExtractMemoriesForRequest({
              userId: input.user.sub,
              sessionId: input.sessionId,
              clientRequestId: requestData.clientRequestId,
              metadataJson: input.sessionContext.metadataJson,
            });
          } catch (error: unknown) {
            logGatewayWarn('memory auto extraction failed after stream completion', error);
          }
          // 失败轮次必须带上上游真实原因：`errorSummary` 会一路流到 IM 回复、
          // `sessions.last_error` 与渠道审计行，硬编码通用文案会让这三处同时失去
          // 排障价值。技术详情单独走 `errorDetail`，只给审计/诊断面板用。
          const failureMessages =
            result.stopReason === 'error'
              ? resolveStreamFailureMessages({
                  upstreamError: result.upstreamError,
                  statusCode: result.statusCode,
                })
              : null;
          return {
            errorSummary: failureMessages
              ? failureMessages.summary
              : (result.upstreamError?.message ?? result.upstreamError?.technicalDetail),
            ...(failureMessages?.detail ? { errorDetail: failureMessages.detail } : {}),
            ...(failureMessages?.code ? { errorCode: failureMessages.code } : {}),
            statusCode: result.statusCode,
            stopReason: toStreamStopReason(result.stopReason),
          };
        }

        const toolCallsResult = await executeToolCalls({
          agentId: route.effectiveAgentId ?? requestData.agentId,
          clientRequestId: requestData.clientRequestId,
          executionContext: createStreamExecutionContext(
            requestData.clientRequestId,
            round + 1,
            requestData,
            input.user.sub,
          ),
          enabledToolNames,
          eventSequence,
          runId,
          signal: abortController.signal,
          sessionContext: input.sessionContext,
          sessionId: input.sessionId,
          state: result.state,
          taskRuntimeGuardContext,
          turnFileDiffs,
          userId: input.user.sub,
          writeChunk: emitChunk,
          workspaceRoot:
            resolveSessionWorkspacePath({
              metadataJson: input.sessionContext.metadataJson,
              sessionId: input.sessionId,
              userId: input.user.sub,
            }) ?? undefined,
        });

        // ── 待发队列「立刻发送」：在当前工具调用边界插入一条用户消息 ──────────
        // 位置是本模块唯一的合法插入点（见 `applyComposerQueueSteeringInsertion`）：
        // 本轮 tool_result 已全部落库，下一轮 `runModelRound` 尚未读历史。
        // 等待审批时**不插**——历史里挂着未回填的 tool_result，插入会破坏
        // `tool_use ↔ tool_result` 配对；条目留在队列，等续跑后的下一个边界。
        // 终结指令马上结束本回合同理不插，留给回合收尾后的队列 auto-run。
        if (!toolCallsResult.hasPendingPermission && !toolCallsResult.terminalInstructionExecuted) {
          applyComposerQueueSteeringInsertion({
            eventSequence,
            route,
            runId,
            sessionId: input.sessionId,
            userId: input.user.sub,
            // 与首条用户消息同源：插入的消息必须带同一份 `<system-reminder>` 段，
            // 否则它会在后续轮次被内存补前缀、下一轮又消失，
            // 该消息之后的 prompt-cache 前缀反复失效。
            syntheticContext: turnSyntheticContext,
            /**
             * 正文 / 思考增量的轮次号由 `runModelRound` 统一注入（见其
             * `buildClientChunk`）。**不要**在这里再包一层。
             *
             * 曾经这条包装写在这个轮次循环里，只覆盖「普通发送」；回答提问后的
             * 续跑走 `stream-runtime.ts` 的 `continueFromApprovedToolResult`，
             * 它的 `writeChunk` 直接 `publishSessionRunEvent`，于是续跑整段没有
             * `round` —— 而 `withReplayRound` 也补不出来（`session_run_events`
             * 存的是请求 base，没有 `:assistant:<n>` 后缀）。客户端只好退回启发式
             * 抑制，误判即丢内容。收口到 `runModelRound` 后，所有调用路径自动一致。
             */
            writeChunk: emitChunk,
          });
        }

        if (toolCallsResult.hasPendingPermission) {
          console.log(
            '[PERMISSION_PAUSE] emitting done with tool_permission, sessionId=',
            input.sessionId,
            'runId=',
            runId,
          );
          emitChunk({
            type: 'done',
            stopReason: 'tool_permission',
            // 权限暂停也必须携带 upstreamSummary，否则前端会沿用上一轮的终态标签（如「已停止」）。
            upstreamSummary: buildRouteOnlyUpstreamSummary(route, 'tool_permission'),
            ...createRunEventMeta(runId, eventSequence),
          });
          setPersistedSessionStateStatus({
            sessionId: input.sessionId,
            status: 'paused',
            userId: input.user.sub,
          });
          wl.flush(ctx, 200);
          return { statusCode: 200, stopReason: 'tool_permission' as const };
        }

        if (toolCallsResult.terminalInstructionExecuted) {
          // 终结指令（`reply_direct` / `request_user_input` / `route_to_orchestrate`）
          // 执行成功 = 本回合的用户可见结果已经落库（消息已写 / 追问已写 /
          // handoff 已建）。此刻立即收尾，不再向模型发起下一轮：否则模型在
          // tool_result 后重新被唤醒，会反复调同一个终结指令（实测 329 轮无限循环）。
          finishTerminalInstructionTurn({
            clientRequestId: requestData.clientRequestId,
            eventSequence,
            flush: () => wl.flush(ctx, 200),
            logContext: 'stream',
            markCompletedOutcome: !shouldKeepPausedState,
            metadataJson: input.sessionContext.metadataJson,
            route,
            runId,
            sessionId: input.sessionId,
            setSessionIdle: !shouldKeepPausedState,
            userId: input.user.sub,
            writeDone: emitChunk,
          });
          return { statusCode: 200, stopReason: 'end_turn' as const };
        }
      }
    } finally {
      clearInterval(runtimeThreadHeartbeat);
      clearSessionRuntimeThread({
        clientRequestId: requestData.clientRequestId,
        sessionId: input.sessionId,
        userId: input.user.sub,
      });
      unsubscribeSessionEvents();
      // Safety net: never strand queued stream deltas when the run unwinds.
      // The bookend chunks already force a flush on the happy path; this
      // covers abort / throw paths that skip the terminal event.
      flushSessionRunEventQueue(input.sessionId);
    }
  })().catch(async (err) => {
    if (abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      console.log('[STREAM_ABORT] session', input.sessionId, 'stream aborted —', String(err));
      // Propagate the abort to any in-flight descendant session streams
      // (delegate_task / look_at / call_omo_agent etc. spawn independent
      // streams keyed by `metadata_json.parentSessionId`). Awaiting the
      // cascade before we emit `done` guarantees the descendant streams
      // have finished writing their tool results / run events so the
      // parent's "cancelled" state is consistent across the lineage.
      // Mirrors opencode #25798 (`fix: task cancellation should
      // propagate`). Bounded by the helper's 10s default budget so a
      // hung child cannot block the user's stop UX indefinitely.
      let cascadeSummary: StreamCancellationSummary | undefined;
      try {
        const cascade = await cancelDescendantSessionStreams({
          rootSessionId: input.sessionId,
          userId: input.user.sub,
          reason: 'parent_aborted',
        });
        if (cascade.cancelledStreamCount > 0 || cascade.visitedDescendantSessionIds.length > 0) {
          console.log(
            '[STREAM_ABORT_CASCADE] session',
            input.sessionId,
            'descendants',
            cascade.visitedDescendantSessionIds.length,
            'cancelledStreams',
            cascade.cancelledStreamCount,
            'durationMs',
            cascade.durationMs,
            cascade.timedOut ? '(timed out)' : '',
          );
        }
        // 父会话停止 = 整段断掉：级联作废子树里挂着的待审批 / 待回答交互。
        // 子会话可能停在「等待审批」而且没有在途流（上面的 stop 无对象可停），
        // 若不作废，父会话已停止、子会话却永远停在 paused——停止与审批互相卡住。
        // 动态 import：避免 stream.ts ↔ permissions/questions 的静态循环依赖。
        if (cascade.visitedDescendantSessionIds.length > 0) {
          try {
            const [
              { cancelPendingPermissionRequestsForSession },
              { cancelPendingQuestionRequestsForSession },
              { reconcileSessionRuntime },
            ] = await Promise.all([
              import('./permissions.js'),
              import('./questions.js'),
              import('../session/session-runtime-reconciler.js'),
            ]);
            for (const descendantId of cascade.visitedDescendantSessionIds) {
              cancelPendingPermissionRequestsForSession({
                sessionId: descendantId,
                userId: input.user.sub,
              });
              cancelPendingQuestionRequestsForSession({
                sessionId: descendantId,
                userId: input.user.sub,
              });
              await reconcileSessionRuntime({
                sessionId: descendantId,
                userId: input.user.sub,
              });
            }
          } catch (interactionCleanupErr) {
            logGatewayWarn('[STREAM_ABORT_CASCADE] descendant interaction cleanup failed', {
              sessionId: input.sessionId,
              error: interactionCleanupErr,
            });
          }
        }
        // Surface the cascade as a structured payload on the `done`
        // chunk so the UI can render a meaningful toast instead of a
        // bare "cancelled". The reason is read from the in-flight
        // entry the cancellation registry stamped — for the user's
        // own stop it stays `user_aborted`; for streams aborted by
        // an upstream cascade it carries the propagated tag so
        // descendant UIs can show "由父会话中断" (T-CANCEL-08).
        const propagatedReason = readPendingCancelReason(
          input.sessionId,
          requestData.clientRequestId,
        );
        cascadeSummary = {
          reason: propagatedReason,
          descendantSessions: cascade.visitedDescendantSessionIds.length,
          cancelledStreams: cascade.cancelledStreamCount,
          cascadeDurationMs: cascade.durationMs,
          timedOut: cascade.timedOut,
        };
      } catch (cascadeErr) {
        logGatewayWarn('[STREAM_ABORT_CASCADE] failed', {
          sessionId: input.sessionId,
          error: cascadeErr,
        });
      }
      emitChunk({
        type: 'done',
        stopReason: 'cancelled',
        upstreamSummary: buildRouteOnlyUpstreamSummary(route, 'cancelled'),
        ...createRunEventMeta(runId, eventSequence),
        ...(cascadeSummary ? { cancellation: cascadeSummary } : {}),
      });
      wl.flush(ctx, 200);
      // 用户主动停止：不算失败，但要留痕（客户端只做弱提示，不报红）。
      // 先写 outcome 再广播状态，理由同收尾路径（广播会带这一列）。
      markSessionTurnOutcome({
        outcome: 'cancelled',
        sessionId: input.sessionId,
        userId: input.user.sub,
      });
      setPersistedSessionStateStatus({
        sessionId: input.sessionId,
        status: 'idle',
        userId: input.user.sub,
      });
      // 用户主动停止：记下这段窗口。子代理随后完成时不得唤醒本会话，否则用户
      // 刚停下就会被自动拉起来继续跑（对齐 opencode 的 `interrupted: "user"` 语义）。
      markSessionStoppedByUser({ sessionId: input.sessionId, userId: input.user.sub });
      return { statusCode: 200, stopReason: 'cancelled' as const };
    }

    const streamErrorDetail = describeError(err);
    // 网关正在关闭：这一轮的失败源是**我们自己**（abort 在飞流 / 拆子系统 /
    // closeDb），不是用户需要知道的业务错误。这里的落库还会二次失败
    // （`Database has closed` → 见 `persistFailedRoundMessage` 的同类说明），
    // 而推送出去只会造出一条永远无法被消费的假错误，并覆盖真实原因。
    // 只记 warn，把原始错误原样抛给调用方（其多为 fire-and-forget，自行吞掉）。
    if (isGatewayShuttingDown()) {
      logGatewayWarn('[stream] 网关关闭中，跳过错误落库与推送', {
        sessionId: input.sessionId,
        clientRequestId: requestData.clientRequestId,
        ...streamErrorDetail,
      });
      throw err;
    }
    // 全流最致命的错误分支：原实现是 console.log（不进结构化日志、无法按级别过滤）
    // 且只保留 message，堆栈丢失后几乎无法定位。现改为 error 级并保留堆栈。
    logGatewayError(`[stream] 流式执行失败：${streamErrorDetail.errorMessage}`, {
      kind: 'STREAM_ERROR',
      sessionId: input.sessionId,
      clientRequestId: requestData.clientRequestId,
      userId: input.user.sub,
      transport: input.transport,
      model: route.model,
      ...streamErrorDetail,
    });
    // 失败留痕：`state_status` 回落 idle 后，列表要靠这一列才知道「上一轮炸了」。
    // 先写 outcome 再广播状态，理由同收尾路径（广播会带这一列）。
    markSessionTurnOutcome({
      outcome: 'error',
      sessionId: input.sessionId,
      userId: input.user.sub,
    });
    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'idle',
      userId: input.user.sub,
    });
    writeAuditLog({
      sessionId: input.sessionId,
      category: 'stream',
      sourceName: 'STREAM_ERROR',
      requestId: requestData.clientRequestId,
      output: {
        message: streamErrorDetail.errorMessage,
        code: 'STREAM_ERROR',
        // 审计表同样保留堆栈：这是事后回溯「当时为什么炸」的唯一持久化证据。
        stack: streamErrorDetail.errorStack,
      },
    });
    appendSessionMessageV2({
      sessionId: input.sessionId,
      userId: input.user.sub,
      role: 'assistant',
      // 用 describeError 的结果而非 `String(err)`：后者对非 Error 的抛出值会退化成
      // "[object Object]"，用户在会话里看到的就是一句毫无信息量的话。
      // 第三参传原始异常：与模型轮次路径共用同一个 buildErrorContent，使同一 STREAM_ERROR
      // 在两条路径下的落库正文一致（`[错误: STREAM_ERROR] 摘要` + `\n\n技术详情：…`），
      // 前端按该标记还原技术详情折叠区。
      content: buildErrorContent('STREAM_ERROR', streamErrorDetail.errorMessage, err),
      clientRequestId: requestData.clientRequestId,
      status: 'error',
      replaceExisting: true,
      modelID: route.model,
      ...(resolveStreamRouteProviderId(route)
        ? { providerID: resolveStreamRouteProviderId(route) }
        : {}),
      ...(requestData.agentId ? { agentId: requestData.agentId } : {}),
    });
    emitChunk(
      createStreamErrorChunk(
        'STREAM_ERROR',
        streamErrorDetail.errorMessage,
        runId,
        buildRouteOnlyUpstreamSummary(route, 'error'),
        requestData.clientRequestId,
      ),
    );
    wl.flush(ctx, 500);
    throw err;
  });

  // 线程级执行句柄：stop-active 在内存表 miss 时的第二级判据。
  // 必须在这里登记（而不是更早）——execution 到这一步才存在；早退分支
  // （finishReservation / failReservation）不会走到这里，因此不会登记到
  // 一条已经结束的运行。
  registerRuntimeExecutionHandle({
    abortController,
    clientRequestId: requestData.clientRequestId,
    execution,
    sessionId: input.sessionId,
    userId: input.user.sub,
  });
  void execution.then(reservation.resolve, reservation.reject);
  // 回合终态：`Stop` hook 需要它——用户在 hook 里要能区分「跑完了 / 被停了 / 出错了」，
  // 只给一个「回合结束」等于把三种完全不同的处置方式混成一种。
  //
  // 必须声明在 `try` **之外**：`finally` 读不到 `catch` 里的局部变量，而在 `finally` 里
  // 重新判断「是否被取消」只能看到信号、看不到实际抛出的错误类型。
  let turnOutcome: 'completed' | 'cancelled' | 'error' = 'completed';
  try {
    return await execution;
  } catch (error) {
    turnOutcome =
      input.signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
        ? 'cancelled'
        : 'error';
    throw error;
  } finally {
    clearReservation();
    // 回合收尾（含失败）：尝试消费下一条待发消息并起下一轮。
    // 必须在 `clearReservation()` 之后——drain 里会用同一张 in-flight 注册表判断
    // 「会话是否仍在跑」，早于释放会被自己挡下。fire-and-forget：这里属于请求返回路径，
    // await 一整轮会把上一轮的响应拖住。
    scheduleComposerQueueAutoRun({ sessionId: input.sessionId, userId: input.user.sub });
    // `Stop` hook：与 drain 同一位置、同一理由（必须在 `clearReservation()` 之后）。
    // fire-and-forget：它是记录性事件，跑几分钟的验证脚本不该拖住响应返回。
    dispatchStopHook({ sessionId: input.sessionId, outcome: turnOutcome });
  }
}

// 实现已移至叶子模块 `stream-sse-encoder.ts`（打破 stream.ts ⇄ stream-model-round.ts 运行时环）；
// 此处仅 re-export 保持对外导出名与签名不变，`stream-routes-plugin.ts` 等下游无需改动。
export { createStreamErrorChunk } from './stream-sse-encoder.js';
