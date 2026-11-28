import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODE_RUN_CALL_PREVIEW_CHARS,
  CODE_RUN_MAX_CODE_CHARS,
  CODE_RUN_MAX_TOOL_CALLS,
} from '../../tools/code-tools.js';
import type { SandboxHandlerContext } from '../../tools/sandbox/context.js';
import { handleCodeRunTool } from '../../tools/sandbox/handlers/code.js';
import { buildSubCallIdentity } from '../../tools/sandbox/sub-call-identity.js';
import type { SandboxExecutionContext } from '../../tools/sandbox/session-context.js';

/**
 * `run_code`（PTC）的契约。
 *
 * 锁三件事：
 *   1. **上下文经济** —— 子调用的完整输出只在代码内存里，回传模型的只有预览；
 *      代码 `return` 的结论才是模型看到的东西。这是 PTC 存在的理由，退化掉
 *      就等于把 `batch` 又写了一遍。
 *   2. **权限语义** —— 子调用撞审批必须冒泡成 `pendingPermissionRequestId`，
 *      不能落成 `error`（否则刷新后 UI 把「等批准」显示成「失败」）。
 *   3. **不重复副作用** —— 审批重放时命中续跑记忆的子调用**不得再执行**。
 */

interface CodeRunOutput {
  ok: boolean;
  result: unknown;
  logs: string[];
  calls: Array<{
    tool: string;
    status: string;
    isError: boolean;
    preview: string;
    resumed?: boolean;
  }>;
  totalCalls: number;
  degradedCalls: number;
}

function readOutput(result: { output: unknown } | null): CodeRunOutput {
  return result?.output as CodeRunOutput;
}

function makeCtx(input: {
  code: string;
  timeoutMs?: number;
  executeNestedTool: SandboxHandlerContext['executeNestedTool'];
  executionContext?: SandboxExecutionContext;
}): SandboxHandlerContext {
  const rawInput: Record<string, unknown> = { code: input.code };
  if (input.timeoutMs !== undefined) rawInput.timeoutMs = input.timeoutMs;
  return {
    request: { toolCallId: 'call-code', toolName: 'run_code', rawInput },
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

function makeEchoExecutor(
  executed: string[],
  outputFor: (value: string) => unknown = (v) => `done:${v}`,
) {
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
        output: outputFor(value),
        isError: false,
        durationMs: 3,
      };
    },
  );
}

describe('run_code（PTC）', () => {
  it('代码内部拿到子调用全文，回传模型的只有预览', async () => {
    const big = 'x'.repeat(CODE_RUN_CALL_PREVIEW_CHARS * 3);
    const executeNestedTool = vi.fn(
      async ({ request }: { request: { toolCallId: string; toolName: string } }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: big,
        isError: false,
        durationMs: 2,
      }),
    );

    const result = await handleCodeRunTool(
      makeCtx({
        code: "const r = await tools.read({ path: 'a' }); return { full: r.length };",
        executeNestedTool,
      }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    // 代码拿到的是全文 —— 它才是消费方。
    expect(output.result).toEqual({ full: big.length });
    // 模型只看到预览：这是 PTC 省上下文的关键，不能被「顺手补全」改掉。
    expect(output.calls).toHaveLength(1);
    expect(output.calls[0]?.preview.length).toBeLessThan(big.length);
    expect(output.calls[0]?.preview.startsWith('xxx')).toBe(true);
    expect(output.totalCalls).toBe(1);
  });

  it('tools.call(name, params) 与 tools.name(params) 等价', async () => {
    const executed: string[] = [];
    const result = await handleCodeRunTool(
      makeCtx({
        code: [
          "const a = await tools.call('echo', { value: 'one' });",
          "const b = await tools.echo({ value: 'two' });",
          'return [a, b];',
        ].join('\n'),
        executeNestedTool: makeEchoExecutor(executed),
      }),
    );

    expect(readOutput(result).result).toEqual(['done:one', 'done:two']);
    expect(executed).toEqual(['one', 'two']);
  });

  it('捕获 console.* 且不泄漏宿主全局（process 不可见）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: [
          "console.log('hello', { a: 1 });",
          "console.error('boom');",
          'return { processType: typeof process, requireType: typeof require };',
        ].join('\n'),
        executeNestedTool: makeEchoExecutor([]),
      }),
    );
    const output = readOutput(result);

    expect(output.logs).toEqual(['[log] hello {"a":1}', '[error] boom']);
    expect(output.result).toEqual({ processType: 'undefined', requireType: 'undefined' });
  });

  it('禁止的子工具不执行，并落成 skipped', async () => {
    const executed: string[] = [];
    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.call('batch', { tool_calls: [] }); return 'unreachable';",
        executeNestedTool: makeEchoExecutor(executed),
      }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(executed).toEqual([]);
    expect(output.calls[0]).toMatchObject({ tool: 'batch', status: 'skipped', isError: true });
  });

  it('子调用撞审批时冒泡 pendingPermissionRequestId，且不落成 error', async () => {
    const executeNestedTool = vi.fn(
      async ({ request }: { request: { toolCallId: string; toolName: string } }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: 'requires approval',
        isError: true,
        durationMs: 1,
        pendingPermissionRequestId: 'perm-1',
      }),
    );

    const result = await handleCodeRunTool(
      makeCtx({ code: "await tools.write({ path: 'a' }); return 1;", executeNestedTool }),
    );

    expect(result?.pendingPermissionRequestId).toBe('perm-1');
    expect(readOutput(result).calls[0]).toMatchObject({ tool: 'write', status: 'pending' });
  });

  it('续跑命中时不再执行子调用，并标记为降级', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      resumeCompletedSubCalls: [
        {
          identity: buildSubCallIdentity('write', { value: 'v1' }),
          output: { preview: 'done:v1', isError: false },
          isError: false,
        },
      ],
    };

    const result = await handleCodeRunTool(
      makeCtx({
        code: "const r = await tools.write({ value: 'v1' }); return r;",
        executeNestedTool: makeEchoExecutor(executed),
        executionContext,
      }),
    );
    const output = readOutput(result);

    // 关键：`write` 绝不能被做第二遍。
    expect(executed).toEqual([]);
    expect(output.calls[0]).toMatchObject({ tool: 'write', resumed: true, status: 'completed' });
    expect(output.degradedCalls).toBe(1);
    // 代码拿到的是预览包（不是二次包装的 JSON 字符串）。
    expect(output.result).toEqual({ __resumed: true, preview: 'done:v1', isError: false });
  });

  it('工具调用次数超上限时报错，不静默截断', async () => {
    const executed: string[] = [];
    const loopBody = Array.from(
      { length: CODE_RUN_MAX_TOOL_CALLS + 1 },
      (_unused, index) => `await tools.echo({ value: '${index}' });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({ code: `${loopBody}\nreturn 'ok';`, executeNestedTool: makeEchoExecutor(executed) }),
    );

    expect(readOutput(result).ok).toBe(false);
    expect(executed).toHaveLength(CODE_RUN_MAX_TOOL_CALLS);
  });

  it('同步死循环被 timeout 中断，不会挂住网关', async () => {
    const result = await handleCodeRunTool(
      makeCtx({ code: 'while (true) {}', timeoutMs: 50, executeNestedTool: makeEchoExecutor([]) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.result).toMatchObject({ error: expect.stringContaining('timed out') });
  });

  it('await tools 不会挂住（then 陷阱）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: 'const t = await tools; return typeof t;',
        timeoutMs: 2_000,
        executeNestedTool: makeEchoExecutor([]),
      }),
    );

    expect(readOutput(result).result).toBe('object');
  });

  it('空 code 与超长 code 都被拦在入口', async () => {
    const empty = await handleCodeRunTool(
      makeCtx({ code: '   ', executeNestedTool: makeEchoExecutor([]) }),
    );
    expect(empty?.isError).toBe(true);

    const tooLong = await handleCodeRunTool(
      makeCtx({
        code: 'x'.repeat(CODE_RUN_MAX_CODE_CHARS + 1),
        executeNestedTool: makeEchoExecutor([]),
      }),
    );
    expect(tooLong?.isError).toBe(true);
    expect(String(tooLong?.output)).toContain(String(CODE_RUN_MAX_CODE_CHARS));
  });
});

/**
 * `OPENAWORK_DISABLE_RUN_CODE=1` 是整体停用开关。两层都要生效，缺一不可：
 * 只隐藏定义挡不住手工构造的请求（历史会话重放 / 第三方客户端），
 * 只拦执行又会让模型看到一个必然失败的工具。
 */
describe('run_code 整体停用开关', () => {
  afterEach(() => {
    delete process.env['OPENAWORK_DISABLE_RUN_CODE'];
  });

  it('禁用时 handler 直接拒绝，不执行任何代码', async () => {
    process.env['OPENAWORK_DISABLE_RUN_CODE'] = '1';
    const executed: string[] = [];

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.echo({ value: 'should-not-run' }); return 1;",
        executeNestedTool: makeEchoExecutor(executed),
      }),
    );

    expect(result?.isError).toBe(true);
    expect(String(result?.output)).toContain('OPENAWORK_DISABLE_RUN_CODE');
    // 关键：代码根本没被执行，子调用一次也没发生。
    expect(executed).toEqual([]);
  });

  it('禁用时不出现在模型工具面，未禁用时在', async () => {
    const { buildGatewayToolDefinitions } = await import('../../tools/tool-definitions.js');
    const namesWhenEnabled = buildGatewayToolDefinitions().map((entry) => entry.function.name);
    expect(namesWhenEnabled).toContain('run_code');

    process.env['OPENAWORK_DISABLE_RUN_CODE'] = '1';
    const namesWhenDisabled = buildGatewayToolDefinitions().map((entry) => entry.function.name);
    expect(namesWhenDisabled).not.toContain('run_code');
    // 只影响自己：其它工具不受牵连。
    expect(namesWhenDisabled).toContain('batch');
  });
});
