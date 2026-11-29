import type { InputImageContent } from '@openAwork/shared';
import { sqliteAll, sqliteRun } from '../infra/db.js';
import { approveToolPermission, listSessionMessagesV2 } from '../message/message-v2-adapter.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import { CODE_RUN_READ_ONLY_TOOLS } from '../tools/code-tools.js';
import { readSubCallOutput } from '../tools/sandbox/sub-call-output-spill.js';
import type { ResumedSideEffectCall } from '../tools/sandbox/code-runtime/replay-ordinal.js';
import { hasPendingSessionInteraction } from '../session/session-runtime-state.js';
import {
  createDefaultSandbox,
  recordBlockedToolCallsForPendingRequest,
} from '../tools/tool-sandbox.js';
import type { ResumedSubCallOutcome } from '../tools/sandbox/session-context.js';
import {
  type ApprovedPermissionResumePayload,
  type BlockedToolCallResumeEntry,
  createStreamExecutionContext,
  streamRequestSchema,
} from './stream.js';
import { buildSingleToolPartialOutputWriter } from './single-tool-live-output.js';

export interface ResumedToolResult {
  attachments?: InputImageContent[];
  isError: boolean;
  output: unknown;
  toolCallId: string;
  toolName: string;
}

/** 将未执行尾部交给仍待决的交互，保留该交互自己的锚点（包括 deciding）。 */
export function deferBlockedToolCalls(input: {
  calls: BlockedToolCallResumeEntry[];
  sessionId: string;
}): void {
  if (input.calls.length === 0) return;
  for (const table of ['question_requests', 'permission_requests'] as const) {
    const rows = sqliteAll<{ id: string; request_payload_json: string | null }>(
      `SELECT id, request_payload_json FROM ${table}
       WHERE session_id = ? AND status IN ('pending', 'deciding')`,
      [input.sessionId],
    );
    for (const row of rows) {
      if (!row.request_payload_json) continue;
      const payload = JSON.parse(row.request_payload_json) as ApprovedPermissionResumePayload;
      const calls = new Map<string, BlockedToolCallResumeEntry>();
      calls.set(payload.toolCallId, {
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        rawInput: payload.rawInput,
      });
      for (const call of payload.blockedToolCalls ?? []) calls.set(call.toolCallId, call);
      for (const call of input.calls) calls.set(call.toolCallId, call);
      sqliteRun(
        `UPDATE ${table} SET request_payload_json = ?
         WHERE id = ? AND status IN ('pending', 'deciding')`,
        [JSON.stringify({ ...payload, blockedToolCalls: [...calls.values()] }), row.id],
      );
    }
  }
}

/**
 * 从「上一次停在审批上的 `batch` 结果」里取出**已经真正跑完**的子调用。
 *
 * 为什么需要它：`completed` 集合按 `!pendingPermissionRequestId && !isError`
 * 判定，而一个被审批挡住的 `batch` 顶层结果永远带着 `pendingPermissionRequestId`
 * → 整批重跑。批里已经成功的 `write` / `edit` 会被执行第二遍。
 *
 * 只收 `status === 'completed'`：
 *   - `pending` 表示「上次没执行、在等批准」，必须本次真跑；
 *   - `error` 与顶层 `completed` 集合的口径保持一致（失败项允许重试）；
 *   - `skipped` 是策略拒绝（禁用子工具 / 超限），重跑也是同一个结果，没有收益。
 */
/**
 * 重建一条 `run_code` 子调用的续跑输出。
 *
 * 优先读**全文落盘**：这样重放时脚本拿到的是真值（`read` 仍是对象），而不是
 * 300 字符预览 —— 后者会让 `(await tools.read(p)).content` 静默变成 undefined。
 * 落盘缺失（首次运行前就中断 / 被 7 天清理 / id 不合法）才回退 preview，并保留
 * `isError`，让 handler 知道这条是降级的（计入 `degradedCalls`）。
 */
function buildSubCallResumeOutput(input: {
  record: Record<string, unknown>;
  sessionId: string;
  parentToolCallId: string | undefined;
  index: number | null;
}): { preview: unknown; isError: boolean; full?: unknown } {
  const isError = input.record['isError'] === true;
  const preview = input.record['preview'];

  if (input.index !== null && input.parentToolCallId !== undefined) {
    const spilled = readSubCallOutput({
      sessionId: input.sessionId,
      toolCallId: input.parentToolCallId,
      index: input.index,
    });
    if (spilled !== null) {
      return { preview, isError, full: { kind: spilled.kind, value: spilled.value } };
    }
  }

  return { preview, isError };
}

/**
 * 从上次落库的 `run_code` 结果里取出**有副作用**的子调用，按副作用序号编号。
 *
 * 编号必须覆盖**全部**副作用调用（含 error / skipped），因为 handler 那边是每次副作用
 * 调用就 +1；只给 completed 编号会让后面所有序号错位，判据当场失效。
 *
 * 输出只带 completed 的条目：非 completed 的一律重跑（失败允许重试），
 * 与既有语义一致。
 */
function readResumeSideEffectCalls(part: {
  output?: unknown;
  toolCallId?: string;
}): ResumedSideEffectCall[] {
  const output = part.output;
  if (!output || typeof output !== 'object') return [];
  const container = output as { calls?: unknown };
  if (!Array.isArray(container.calls)) return [];

  const collected: ResumedSideEffectCall[] = [];
  let ordinal = -1;
  for (const entry of container.calls) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const tool = record['tool'];
    if (typeof tool !== 'string' || tool.length === 0) continue;
    // 只读调用不占号 —— 否则中间只读数量一变，后面所有副作用序号就偏移。
    if (CODE_RUN_READ_ONLY_TOOLS.has(tool)) continue;
    ordinal += 1;
    if (record['status'] !== 'completed') continue;
    const identity = record['identity'];
    if (typeof identity !== 'string' || identity.length === 0) continue;
    const durationMs = record['durationMs'];
    collected.push({
      ordinal,
      tool,
      identity,
      output: record['preview'],
      isError: record['isError'] === true,
      ...(typeof durationMs === 'number' ? { durationMs } : {}),
    });
  }
  return collected;
}

function readResumeCompletedSubCalls(
  part: { output?: unknown; toolCallId?: string },
  sessionId: string,
): ResumedSubCallOutcome[] {
  const output = part.output;
  if (!output || typeof output !== 'object') return [];
  const container = output as { results?: unknown; calls?: unknown };
  /**
   * 两个容器都要读：`batch` 的子调用记录在 `results`，`run_code` 的在 `calls`。
   * 条目形状同源（identity / status / isError / durationMs），差别只在输出字段——
   * batch 留完整 `output`，run_code 只留 `preview`（全文刻意不回传模型）。
   *
   * 漏读 `calls` 的后果不是「少一条审计」，而是 run_code 在审批重放时把已完成
   * 的子调用**再执行一遍**（`write` / `bash` 做第二次）—— 与 batch 修过的
   * P0-1 是同一个缺陷，只是换了个工具。
   */
  const lists = [container.results, container.calls].filter((value): value is unknown[] =>
    Array.isArray(value),
  );
  if (lists.length === 0) return [];

  const collected: ResumedSubCallOutcome[] = [];
  for (const list of lists) {
    // `calls` 列表的**数组下标就是子调用 index**（handler 的 `settle` 按递增顺序 push），
    // 落盘文件名用的正是这个 index。`results`（batch）不参与落盘，故不传下标。
    const isCallsList = list === container.calls;
    for (const [listIndex, entry] of list.entries()) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (record['status'] !== 'completed') continue;
      const identity = record['identity'];
      if (typeof identity !== 'string' || identity.length === 0) continue;
      const durationMs = record['durationMs'];
      collected.push({
        identity,
        // batch 有完整 `output`；run_code 只有 `preview`，包成同形状交给消费方。
        output:
          record['output'] !== undefined
            ? record['output']
            : buildSubCallResumeOutput({
                record,
                sessionId,
                parentToolCallId: part.toolCallId,
                index: isCallsList ? listIndex : null,
              }),
        isError: record['isError'] === true,
        ...(typeof durationMs === 'number' ? { durationMs } : {}),
      });
    }
  }
  return collected;
}

/** 批准和回答共用同一沙箱、权限阶梯和实时输出通道，遇到下一交互即交接尾部。 */
export async function replayBlockedToolCalls(input: {
  calls: BlockedToolCallResumeEntry[];
  payload: ApprovedPermissionResumePayload;
  sessionId: string;
  userId: string;
  onResult: (result: ResumedToolResult) => Promise<void>;
  signal: AbortSignal;
}): Promise<ResumedToolResult[]> {
  const completed = new Set<string>();
  /** `toolCallId` → 上一次那批里已完成的子调用（仅供 `batch` 使用）。 */
  const batchResumeMemory = new Map<string, ResumedSubCallOutcome[]>();
  /** `toolCallId` → 上次那批里**有副作用**的子调用（按副作用序号编号，仅 `run_code`）。 */
  const sideEffectResumeMemory = new Map<string, ResumedSideEffectCall[]>();
  for (const message of listSessionMessagesV2(input)) {
    for (const part of message.content) {
      if (part.type !== 'tool_result') continue;
      if (part.pendingPermissionRequestId) {
        const resumedSubCalls = readResumeCompletedSubCalls(part, input.sessionId);
        if (resumedSubCalls.length > 0) {
          batchResumeMemory.set(part.toolCallId, resumedSubCalls);
        }
        const sideEffectCalls = readResumeSideEffectCalls(part);
        if (sideEffectCalls.length > 0) {
          sideEffectResumeMemory.set(part.toolCallId, sideEffectCalls);
        }
        continue;
      }
      if (!part.isError) {
        completed.add(part.toolCallId);
      }
    }
  }
  const calls = input.calls.filter((call) => !completed.has(call.toolCallId));
  if (calls.length === 0) return [];
  const sandbox = createDefaultSandbox([], { userId: input.userId });
  const executionContext = createStreamExecutionContext(
    input.payload.clientRequestId,
    input.payload.nextRound,
    streamRequestSchema.parse(input.payload.requestData),
    input.userId,
  );
  const results: ResumedToolResult[] = [];
  for (const [index, call] of calls.entries()) {
    if (completed.has(call.toolCallId)) continue;
    input.signal.throwIfAborted();
    if (hasPendingSessionInteraction(input.sessionId)) {
      deferBlockedToolCalls({ calls: calls.slice(index), sessionId: input.sessionId });
      break;
    }
    approveToolPermission({
      sessionId: input.sessionId,
      userId: input.userId,
      callID: call.toolCallId,
      title: call.toolName,
    });
    const resumeCompletedSubCalls = batchResumeMemory.get(call.toolCallId);
    const resumeSideEffectCalls = sideEffectResumeMemory.get(call.toolCallId);
    let result;
    try {
      result = await sandbox.execute(call, input.signal, input.sessionId, {
        ...executionContext,
        // 上一次已跑完的子调用交给 batch 复用，避免重复执行有副作用的工具。
        ...(resumeCompletedSubCalls ? { resumeCompletedSubCalls } : {}),
        ...(resumeSideEffectCalls ? { resumeSideEffectCalls } : {}),
        onPartialOutput: buildSingleToolPartialOutputWriter({
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          clientRequestId: input.payload.clientRequestId,
          writeChunk: (chunk) => {
            publishSessionRunEvent(input.sessionId, chunk, {
              clientRequestId: input.payload.clientRequestId,
            });
          },
        }),
      });
    } catch (error) {
      // 只结算实际失败的调用；已经成功的调用和未开始的尾部均不能被覆盖。
      await input.onResult({
        isError: true,
        output: error instanceof Error ? error.message : String(error),
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      });
      throw error;
    }
    if (result.pendingPermissionRequestId) {
      recordBlockedToolCallsForPendingRequest(
        result.pendingPermissionRequestId,
        calls.slice(index),
      );
      break;
    }
    const resumedResult: ResumedToolResult = {
      ...(result.attachments ? { attachments: result.attachments } : {}),
      isError: result.isError,
      output: result.output,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
    };
    await input.onResult(resumedResult);
    results.push(resumedResult);
    completed.add(call.toolCallId);
  }
  return results;
}
