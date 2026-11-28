/**
 * batch 域 handler(261009-tool-sandbox 拆分 P2 / T-11)。
 *
 * 由 `tool-sandbox.ts::executeGatewayManagedToolImpl` 原位搬出,零行为变更:
 * batch 分支体逐字保留(子工具递归经 `ctx.executeNestedTool` 走
 * `ToolSandbox.execute` 全路径,不跑后置钩子)。派发顺序仍由门面的 if 链决定
 * (本模块不参与顺序决策)。
 */

import type { ToolCallRequest, ToolCallResult } from '@openAwork/agent-core';
import type { BatchSubToolProgress } from '@openAwork/shared';
import { logGatewayWarn } from '../../../infra/gateway-logger.js';
import {
  BATCH_SUB_OUTPUT_MAX_CHARS,
  BATCH_TOOL_DISALLOWED,
  BATCH_TOOL_MAX_CALLS,
  buildBatchSubOutputTruncationNotice,
} from '../../batch-tools.js';
import type { SandboxHandlerContext } from '../context.js';
import type { SandboxExecutionContext } from '../session-context.js';
import { buildSubCallIdentity, ResumedSubCallPool } from '../sub-call-identity.js';

/**
 * 子调用的终态。与实时进度通道 `BatchSubToolStatus` 同词表，
 * 但多一个 `pending`：子调用撞审批时挂起（`sandbox.execute` 返回带
 * `pendingPermissionRequestId` 的错误结果），UI 必须把它渲染成「待审批」
 * 而不是「失败」——刷新后靠的就是这里落盘的 `status`。
 */
type BatchSubStatus = 'completed' | 'error' | 'skipped' | 'pending';

/**
 * 落进顶层 `tool_result.output.results[]` 的单条子调用记录。
 *
 * `identity` 同时承担两个职责：
 *   1. 审计 —— 看得出「这条是哪个工具、什么参数」，无需再抄一份完整参数
 *      （`write` 的 content 会把它撑爆，且整份 results 受 200k 字符上限约束）；
 *   2. 续跑记忆的键 —— 见 `sub-call-identity.ts`。
 */
interface BatchSubResultRecord {
  tool: string;
  identity: string;
  status: BatchSubStatus;
  isError: boolean;
  output: unknown;
  durationMs?: number;
}

/**
 * 在**结构内**裁剪单条子结果，让整批 JSON 始终合法。
 *
 * 不交给 `tool-output-truncator` 的通用截断：它按行 + 按字节取头部，作用在
 * `state.output` 这个字符串上，切一刀就把 `{results:[...]}` 切成非法 JSON ——
 * 模型只能猜结构，前端刷新后也解析不出来。
 *
 * 只处理 `string`：膨胀源就是这类输出（`read` / `grep` / `bash` 的正文）。
 * 对象型输出若强行序列化再截断会改变类型，破坏前端按类型分发的渲染契约，
 * 因此留给整批的 200k 存储上限兜底。
 */
function clipSubOutput(tool: string, output: unknown): unknown {
  if (typeof output !== 'string') return output;
  if (output.length <= BATCH_SUB_OUTPUT_MAX_CHARS) return output;
  return (
    output.slice(0, BATCH_SUB_OUTPUT_MAX_CHARS) +
    buildBatchSubOutputTruncationNotice({ tool, originalChars: output.length })
  );
}

export async function handleBatchTool(ctx: SandboxHandlerContext): Promise<ToolCallResult | null> {
  const { request, rawInput, executionContext } = ctx;
  const toolCallsValue = rawInput.tool_calls;
  if (!Array.isArray(toolCallsValue) || toolCallsValue.length === 0) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: 'batch requires a non-empty tool_calls array',
      isError: true,
      durationMs: 0,
    };
  }

  const selectedToolCalls = toolCallsValue.slice(0, BATCH_TOOL_MAX_CALLS);
  const droppedToolCalls = toolCallsValue.slice(BATCH_TOOL_MAX_CALLS);

  let pendingRequestId: string | undefined;
  const onProgress = executionContext?.onBatchProgress;
  const totalCount = selectedToolCalls.length;

  // 续跑记忆：审批暂停会让本批整体重放（顶层 `tool_result` 带
  // `pendingPermissionRequestId`，`replayBlockedToolCalls` 的 `completed`
  // 集合把它排除）。上一次已经真正跑完的子调用从这里取回产出，命中即复用、
  // 不再执行 —— 否则 `write` / `edit` / `bash` 里的破坏性命令会被做第二遍。
  const resumedPool = new ResumedSubCallPool(
    (executionContext?.resumeCompletedSubCalls ?? []).map((entry) => ({
      identity: entry.identity,
      output: {
        output: entry.output,
        isError: entry.isError,
        durationMs: entry.durationMs,
      },
    })),
  );

  // Build initial sub-tool status array for progress reporting.
  const subToolStates: BatchSubToolProgress[] = selectedToolCalls.map((entry, index) => {
    const tool =
      entry && typeof entry === 'object' && typeof entry.tool === 'string' ? entry.tool : 'unknown';
    return { index, tool, status: 'running' };
  });

  // Emit initial "all running" snapshot.
  if (onProgress) {
    onProgress([...subToolStates], 0, totalCount);
  }

  const results: BatchSubResultRecord[] = await Promise.all(
    selectedToolCalls.map(async (entry, index) => {
      if (!entry || typeof entry !== 'object') {
        const progress: BatchSubToolProgress = {
          index,
          tool: 'unknown',
          status: 'error',
          output: `Invalid batch tool call at index ${index}`,
          isError: true,
        };
        subToolStates[index] = progress;
        if (onProgress) {
          const completedCount = subToolStates.filter((s) => s.status !== 'running').length;
          onProgress([...subToolStates], completedCount, totalCount);
        }
        return {
          tool: 'unknown',
          identity: '',
          status: 'error' as const,
          isError: true,
          output: `Invalid batch tool call at index ${index}`,
        };
      }

      const tool = typeof entry.tool === 'string' ? entry.tool : '';
      const parameters =
        entry.parameters && typeof entry.parameters === 'object' ? entry.parameters : null;
      if (!tool || !parameters) {
        const progress: BatchSubToolProgress = {
          index,
          tool: tool || 'unknown',
          status: 'error',
          output: `Batch entry ${index} requires tool and object-shaped parameters`,
          isError: true,
        };
        subToolStates[index] = progress;
        if (onProgress) {
          const completedCount = subToolStates.filter((s) => s.status !== 'running').length;
          onProgress([...subToolStates], completedCount, totalCount);
        }
        return {
          tool: tool || 'unknown',
          identity: '',
          status: 'error' as const,
          isError: true,
          output: `Batch entry ${index} requires tool and object-shaped parameters`,
        };
      }

      if (BATCH_TOOL_DISALLOWED.has(tool)) {
        // 拒绝文案必须交代「为什么不能 + 该怎么办」，否则模型只会看到一句
        // 冷冰冰的英文并原样重试（2026-10-18 排障：同一 batch 里 6 个 mcp_call
        // 子调用全部失败后模型又重组了一个 batch 继续撞同一堵墙）。
        const reason =
          tool === 'batch'
            ? 'batch 工具不允许嵌套自身（会产生无法追踪的审批上下文）。请把内层各调用拆成顶层调用单独发出。'
            : 'MCP 类工具需要独立的权限审计与审批流，无法在 batch 子调用里执行。请把该调用拆出来在 batch 外单独发起（顶层直接调 mcp_call，或 flat MCP 模式下的 mcp__<server>__<tool>），batch 里只保留可并行的本地工具调用。';
        const progress: BatchSubToolProgress = {
          index,
          tool,
          status: 'skipped',
          output: `${tool} 不能作为 batch 子调用：${reason}`,
          isError: true,
        };
        subToolStates[index] = progress;
        if (onProgress) {
          const completedCount = subToolStates.filter((s) => s.status !== 'running').length;
          onProgress([...subToolStates], completedCount, totalCount);
        }
        return {
          tool,
          identity: buildSubCallIdentity(tool, parameters),
          status: 'skipped' as const,
          isError: true,
          output: `${tool} 不能作为 batch 子调用：${reason}`,
        };
      }

      // 续跑命中：该子调用上一次已经跑完，直接复用产出，不重新执行。
      const identity = buildSubCallIdentity(tool, parameters);
      const resumed = resumedPool.take(identity);
      if (resumed) {
        const cached = resumed.output as {
          output: unknown;
          isError: boolean;
          durationMs?: number;
        };
        const cachedOutput = clipSubOutput(tool, cached.output);
        const progress: BatchSubToolProgress = {
          index,
          tool,
          status: cached.isError ? 'error' : 'completed',
          output: cachedOutput,
          isError: cached.isError,
          ...(cached.durationMs === undefined ? {} : { durationMs: cached.durationMs }),
        };
        subToolStates[index] = progress;
        if (onProgress) {
          const completedCount = subToolStates.filter((s) => s.status !== 'running').length;
          onProgress([...subToolStates], completedCount, totalCount);
        }
        return {
          tool,
          identity,
          status: (cached.isError ? 'error' : 'completed') as BatchSubStatus,
          isError: cached.isError,
          output: cachedOutput,
          ...(cached.durationMs === undefined ? {} : { durationMs: cached.durationMs }),
        };
      }

      const subStartAt = Date.now();
      const subRequest: ToolCallRequest = {
        toolCallId: `${request.toolCallId}:${index}`,
        toolName: tool,
        rawInput: parameters,
      };
      // Per-sub-call execution context that injects a partial-output
      // wrapper. When a streaming-capable dispatcher (bash) calls
      // onPartialOutput with the rolling stdout snapshot, we stitch
      // that into subToolStates[index].partialOutput and fan out via
      // onProgress so the SSE channel (and ultimately the UI) sees
      // live terminal output for in-flight sub-tools.
      const subExecutionContext: SandboxExecutionContext = {
        ...(executionContext ?? {}),
        onPartialOutput: (text: string) => {
          const current = subToolStates[index];
          // Only patch if the sub-tool is still in `running` state —
          // a late chunk arriving after we've already written the
          // final progress entry must not clobber the completed
          // result.
          if (!current || current.status !== 'running') return;
          subToolStates[index] = { ...current, partialOutput: text };
          if (onProgress) {
            const completedCount = subToolStates.filter((s) => s.status !== 'running').length;
            onProgress([...subToolStates], completedCount, totalCount);
          }
        },
      };
      // Per-sub-call resilience: `sandbox.execute` is a large recursive
      // dispatcher and not every branch normalizes a failure into
      // `{ isError: true }` — some throw (validation, provider, fs, mcp).
      // This runs inside `Promise.all(...)`, so a single throwing sub-tool
      // would reject the whole batch and discard every sibling's result,
      // defeating the batch tool's purpose. Catch per sub-call and degrade
      // to an error result so the rest of the batch still completes.
      let subResult: ToolCallResult;
      try {
        subResult = await ctx.executeNestedTool({
          executionContext: subExecutionContext,
          request: subRequest,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logGatewayWarn(`[batch] 子工具 ${tool}（#${index}）执行抛错，已降级为错误结果：${message}`);
        const failProgress: BatchSubToolProgress = {
          index,
          tool,
          status: 'error',
          output: `Batch sub-tool "${tool}" threw: ${message}`,
          isError: true,
          durationMs: Date.now() - subStartAt,
        };
        subToolStates[index] = failProgress;
        if (onProgress) {
          const completedCount = subToolStates.filter((s) => s.status !== 'running').length;
          onProgress([...subToolStates], completedCount, totalCount);
        }
        return {
          tool,
          identity,
          status: 'error' as const,
          isError: true,
          output: `Batch sub-tool "${tool}" threw: ${message}`,
          durationMs: Date.now() - subStartAt,
        };
      }
      if (!pendingRequestId && subResult.pendingPermissionRequestId) {
        pendingRequestId = subResult.pendingPermissionRequestId;
      }

      // 撞审批的子调用：`sandbox.execute` 用一个带 `pendingPermissionRequestId`
      // 的错误结果表示「没执行、在等批准」。它不能落成 `error` —— 否则刷新后
      // UI 会把「等待你点批准」显示成「执行失败」。
      const subStatus: BatchSubStatus = subResult.pendingPermissionRequestId
        ? 'pending'
        : subResult.isError
          ? 'error'
          : 'completed';
      // 结构内裁剪：见 `clipSubOutput` 的文件内注释。必须在这里做，
      // 而不是交给模型视图的通用字符串截断。
      const clippedOutput = clipSubOutput(tool, subResult.output);
      const progress: BatchSubToolProgress = {
        index,
        tool,
        status: subResult.isError ? 'error' : 'completed',
        output: clippedOutput,
        // partialOutput intentionally omitted — the final `output`
        // supersedes it and the UI should switch to the real card.
        isError: subResult.isError,
        durationMs: Date.now() - subStartAt,
      };
      subToolStates[index] = progress;
      if (onProgress) {
        const completedCount = subToolStates.filter((s) => s.status !== 'running').length;
        onProgress([...subToolStates], completedCount, totalCount);
      }

      return {
        tool,
        identity,
        status: subStatus,
        isError: subResult.isError,
        output: clippedOutput,
        durationMs: Date.now() - subStartAt,
      };
    }),
  );

  for (const [index, droppedEntry] of droppedToolCalls.entries()) {
    const tool =
      droppedEntry && typeof droppedEntry === 'object' && typeof droppedEntry.tool === 'string'
        ? droppedEntry.tool
        : 'unknown';
    const droppedParameters =
      droppedEntry && typeof droppedEntry === 'object'
        ? ((droppedEntry as { parameters?: unknown }).parameters ?? null)
        : null;
    results.push({
      tool,
      identity: buildSubCallIdentity(tool, droppedParameters),
      status: 'skipped' as const,
      isError: true,
      output: `Batch accepts at most ${BATCH_TOOL_MAX_CALLS} tool calls; entry ${BATCH_TOOL_MAX_CALLS + index} was ignored`,
    });
  }

  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: { results, total: results.length },
    isError: results.some((result) => result.isError),
    durationMs: 0,
    ...(pendingRequestId ? { pendingPermissionRequestId: pendingRequestId } : {}),
  };
}
