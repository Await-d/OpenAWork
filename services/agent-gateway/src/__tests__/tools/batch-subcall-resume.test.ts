import { describe, expect, it, vi } from 'vitest';
import { BATCH_SUB_OUTPUT_MAX_CHARS } from '../../tools/batch-tools.js';
import type { SandboxHandlerContext } from '../../tools/sandbox/context.js';
import { handleBatchTool } from '../../tools/sandbox/handlers/batch.js';
import { buildSubCallIdentity } from '../../tools/sandbox/sub-call-identity.js';
import type { SandboxExecutionContext } from '../../tools/sandbox/session-context.js';

/**
 * `batch` 的两个既有缺陷（P0）。
 *
 * 缺陷 1（重复副作用）：审批暂停时顶层 `batch` 的 `tool_result` 带着
 * `pendingPermissionRequestId`，`replayBlockedToolCalls` 的 `completed` 集合
 * 会把它排除 → 整批重跑。以往已经成功的子调用（`write` / `edit`）会被执行第二遍。
 *
 * 缺陷 2（刷新后状态退化）：落盘的 `results` 只有 `{tool, isError, output}`，
 * 缺 `status` / `durationMs`。前端 `batch-tool-call-card.tsx` 因此只能按
 * `isError` 猜状态 —— `skipped` 会显示成失败、待审批的子行失去语义。
 *
 * 这里直接驱动 handler（手工构造 `SandboxHandlerContext`），不经过权限阶梯：
 * 要锁的是「续跑语义」与「产出契约」，不是授权判定。
 */

function makeCtx(input: {
  toolCalls: Array<{ tool: string; parameters: Record<string, unknown> }>;
  executeNestedTool: SandboxHandlerContext['executeNestedTool'];
  executionContext?: SandboxExecutionContext;
}): SandboxHandlerContext {
  const rawInput = { tool_calls: input.toolCalls };
  return {
    request: { toolCallId: 'call-batch', toolName: 'batch', rawInput },
    sessionId: 'session-1',
    rawInput,
    signal: new AbortController().signal,
    observability: undefined,
    executionContext: input.executionContext,
    sshResolution: null,
    executeGatewayManagedTool: async () => null,
    executeNestedTool: input.executeNestedTool,
  };
}

function makeOkExecutor(executed: string[]) {
  return vi.fn(
    async ({
      request,
    }: {
      request: { toolCallId: string; toolName: string; rawInput: unknown };
    }) => {
      const value = String((request.rawInput as { value?: unknown }).value ?? '');
      executed.push(value);
      return {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: `done:${value}`,
        isError: false,
        durationMs: 5,
      };
    },
  );
}

describe('batch 子调用产出契约（缺陷 2）', () => {
  it('每个子结果都带 status / durationMs / identity，前端不再靠 isError 猜状态', async () => {
    const executed: string[] = [];
    const result = await handleBatchTool(
      makeCtx({
        toolCalls: [{ tool: 'unit_tool', parameters: { value: 'a' } }],
        executeNestedTool: makeOkExecutor(executed),
      }),
    );

    const output = result?.output as { results: Array<Record<string, unknown>> };
    const first = output.results[0]!;

    expect(first['status']).toBe('completed');
    expect(typeof first['durationMs']).toBe('number');
    expect(typeof first['identity']).toBe('string');
    expect(first['identity']).toBe(buildSubCallIdentity('unit_tool', { value: 'a' }));
  });

  it('被禁用/超限的子调用落 status=skipped，而不是混进 isError 里', async () => {
    const executed: string[] = [];
    const result = await handleBatchTool(
      makeCtx({
        toolCalls: [{ tool: 'mcp_call', parameters: { serverId: 's', toolName: 't' } }],
        executeNestedTool: makeOkExecutor(executed),
      }),
    );

    const output = result?.output as { results: Array<Record<string, unknown>> };
    expect(output.results[0]?.['status']).toBe('skipped');
  });
});

describe('batch 子结果的体积裁剪（缺陷 3）', () => {
  it('单个子结果超长时在结构内裁剪，而不是让整份 JSON 被通用截断切断', async () => {
    const bigOutput = 'x'.repeat(20_000);
    const executeNestedTool = vi.fn(
      async ({
        request,
      }: {
        request: { toolCallId: string; toolName: string; rawInput: unknown };
      }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: bigOutput,
        isError: false,
        durationMs: 3,
      }),
    );

    const result = await handleBatchTool(
      makeCtx({
        toolCalls: [{ tool: 'read', parameters: { filePath: 'big.txt' } }],
        executeNestedTool,
      }),
    );

    const output = result?.output as { results: Array<{ output: unknown }> };
    const subOutput = output.results[0]?.output;
    expect(typeof subOutput).toBe('string');
    const text = subOutput as string;

    // 保留头部 + 明确的裁剪说明（告诉模型「要全文就单独调 read」）。
    expect(text.length).toBeLessThan(bigOutput.length);
    expect(text.length).toBeLessThanOrEqual(BATCH_SUB_OUTPUT_MAX_CHARS + 400);
    expect(text.startsWith('x'.repeat(100))).toBe(true);
    expect(text).toContain('已截断');
    expect(text).toContain('单独调用 read');
  });

  it('整批序列化后仍能被 JSON.parse 还原（结构完整）', async () => {
    const executeNestedTool = vi.fn(
      async ({
        request,
      }: {
        request: { toolCallId: string; toolName: string; rawInput: unknown };
      }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: 'y'.repeat(15_000),
        isError: false,
        durationMs: 1,
      }),
    );

    const result = await handleBatchTool(
      makeCtx({
        toolCalls: [
          { tool: 'read', parameters: { filePath: 'a.txt' } },
          { tool: 'read', parameters: { filePath: 'b.txt' } },
        ],
        executeNestedTool,
      }),
    );

    const serialized = JSON.stringify(result?.output);
    const parsed = JSON.parse(serialized) as { results: unknown[]; total: number };
    expect(parsed.total).toBe(2);
    expect(parsed.results).toHaveLength(2);
  });

  it('未超限的子结果原样保留，不加任何裁剪标记', async () => {
    const executed: string[] = [];
    const result = await handleBatchTool(
      makeCtx({
        toolCalls: [{ tool: 'unit_tool', parameters: { value: 'a' } }],
        executeNestedTool: makeOkExecutor(executed),
      }),
    );

    const output = result?.output as { results: Array<{ output: unknown }> };
    expect(output.results[0]?.output).toBe('done:a');
  });
});

describe('batch 续跑幂等（缺陷 1）', () => {
  it('跳过上一次已完成的子调用，不重复执行有副作用的工具', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      resumeCompletedSubCalls: [
        {
          identity: buildSubCallIdentity('write_tool', { value: 'a' }),
          output: 'done:a',
          isError: false,
          durationMs: 7,
        },
      ],
    };

    const result = await handleBatchTool(
      makeCtx({
        toolCalls: [
          { tool: 'write_tool', parameters: { value: 'a' } },
          { tool: 'write_tool', parameters: { value: 'b' } },
        ],
        executeNestedTool: makeOkExecutor(executed),
        executionContext,
      }),
    );

    // 'a' 上一次已经写过了 —— 续跑只应执行 'b'。
    expect(executed).toEqual(['b']);

    const output = result?.output as { results: Array<{ output: unknown }> };
    expect(output.results[0]?.output).toBe('done:a');
    expect(output.results[1]?.output).toBe('done:b');
    expect(result?.isError).toBe(false);
  });

  it('同一 batch 内两条完全相同的调用只跳过一次，第二条照常执行', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      resumeCompletedSubCalls: [
        {
          identity: buildSubCallIdentity('read', { path: 'a.ts' }),
          output: 'content-of-a',
          isError: false,
        },
      ],
    };

    await handleBatchTool(
      makeCtx({
        toolCalls: [
          { tool: 'read', parameters: { path: 'a.ts' } },
          { tool: 'read', parameters: { path: 'a.ts' } },
        ],
        executeNestedTool: makeOkExecutor(executed),
        executionContext,
      }),
    );

    // 记录里只有一条 → 只能跳过第一条，第二条必须真跑。
    expect(executed).toHaveLength(1);
  });

  it('按身份而非 index 匹配：续跑时条目顺序被打乱也不会张冠李戴', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      resumeCompletedSubCalls: [
        {
          identity: buildSubCallIdentity('write_tool', { value: 'a' }),
          output: 'done:a',
          isError: false,
        },
      ],
    };

    // 模型重发时把 'b' 放到了前面。
    const result = await handleBatchTool(
      makeCtx({
        toolCalls: [
          { tool: 'write_tool', parameters: { value: 'b' } },
          { tool: 'write_tool', parameters: { value: 'a' } },
        ],
        executeNestedTool: makeOkExecutor(executed),
        executionContext,
      }),
    );

    expect(executed).toEqual(['b']);
    const output = result?.output as { results: Array<{ output: unknown }> };
    expect(output.results[0]?.output).toBe('done:b');
    expect(output.results[1]?.output).toBe('done:a');
  });

  it('上一次失败的子调用不算已完成，续跑时会重试', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      // 只记成功项；error 不入池（与 replayBlockedToolCalls 顶层语义一致）。
      resumeCompletedSubCalls: [],
    };

    await handleBatchTool(
      makeCtx({
        toolCalls: [{ tool: 'flaky_tool', parameters: { value: 'x' } }],
        executeNestedTool: makeOkExecutor(executed),
        executionContext,
      }),
    );

    expect(executed).toEqual(['x']);
  });
});
