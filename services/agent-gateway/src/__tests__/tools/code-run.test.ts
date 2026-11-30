import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODE_RUN_CALL_PREVIEW_CHARS,
  CODE_RUN_LOG_MAX_ENTRIES,
  CODE_RUN_MAX_CALL_RECORDS,
  CODE_RUN_MAX_CODE_CHARS,
  CODE_RUN_MAX_TOOL_CALLS,
  codeRunToolDefinition,
} from '../../tools/code-tools.js';
import type { SandboxHandlerContext } from '../../tools/sandbox/context.js';
import { handleCodeRunTool } from '../../tools/sandbox/handlers/code.js';
import {
  resetCodeRuntimeProvider,
  setCodeRuntimeProvider,
} from '../../tools/sandbox/code-runtime/index.js';
import {
  consumePendingCodeRun,
  readShadowMarkerCount,
  resetShadowMarkers,
} from '../../tools/sandbox/code-runtime/parked-run-shadow.js';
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
  logsTruncated: number;
  callsTruncated: number;
  failure?: { kind: string; message: string };
  calls: Array<{
    tool: string;
    status: string;
    isError: boolean;
    preview: string;
    resumed?: boolean;
  }>;
  totalCalls: number;
  degradedCalls: number;
  /** 重放不一致时网关额外下发的证据块（calls + notice）。 */
  replayDivergence?: unknown;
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

/**
 * 工具描述里的「返回值契约」必须与真实工具行为一致。
 *
 * 这条回归的由来：描述里曾写着 `for (const f of files.files)` 与
 * `r.matches.length`，而 `glob` / `grep` 的 outputSchema 都是 `z.string()`。
 * 模型照着示例写，`files.files` 是 `undefined`——`x?.length ?? 0` 静默变成 0，
 * 脚本 `ok: true` 但结论全空，比抛错难查得多（第一次用就踩中）。
 *
 * 两件事都要锁：示例能真正跑通（正向），以及错误写法不会被顺手加回来（反向）。
 */
describe('run_code 的 tools.* 返回值契约', () => {
  it('glob / grep 返回字符串、read 返回对象，描述里的写法可正常消费', async () => {
    const executeNestedTool = vi.fn(
      async ({
        request,
      }: {
        request: { toolCallId: string; toolName: string; rawInput: unknown };
      }) => {
        // 按 path 区分：只有 a.ts 命中 TODO，模拟真实 grep 行为。
        // 未命中时返回真实实现的哨兵字符串（不是空串）——描述与实现的契约因此
        // 在这里也被覆盖到：把哨兵当路径消费会被 `includes("TODO")` 判假。
        const grepPath = (request.rawInput as { path?: unknown }).path;
        const output =
          request.toolName === 'glob'
            ? 'a.ts\nb.ts'
            : request.toolName === 'grep'
              ? grepPath === 'a.ts'
                ? 'a.ts:1:TODO fix'
                : 'No files found'
              : { path: 'a.ts', content: 'hello', truncated: false };
        return {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output,
          isError: false,
          durationMs: 1,
        };
      },
    );

    const result = await handleCodeRunTool(
      makeCtx({
        code: [
          'const paths = (await tools.glob({ pattern: "**/*.ts" })).split("\\n").filter(Boolean);',
          'const hits = [];',
          'for (const p of paths) {',
          '  const out = await tools.grep({ pattern: "TODO", path: p });',
          '  if (out.includes("TODO")) hits.push(p);',
          '}',
          'const file = await tools.read({ path: "a.ts" });',
          'return {',
          '  pathCount: paths.length,',
          '  hits,',
          '  content: file.content,',
          '  contentType: typeof file.content,',
          '};',
        ].join('\n'),
        executeNestedTool,
      }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    expect(output.result).toEqual({
      pathCount: 2,
      hits: ['a.ts'],
      content: 'hello',
      contentType: 'string',
    });
  });

  it('描述里不得出现与真实 schema 相悖的字段假设', () => {
    const description = codeRunToolDefinition.description ?? '';
    // glob / grep 的 outputSchema 都是 z.string()，没有 .files / .matches。
    expect(description).not.toContain('files.files');
    expect(description).not.toContain('r.matches');
    // 契约说明必须在场，否则模型只能靠猜。
    expect(description).toContain('返回值契约');
    expect(description).toContain('.content');
    expect(description).toContain('.output');
  });

  it('描述里的「无匹配」语义与实现一致（哨兵字符串而不是空串）', () => {
    const description = codeRunToolDefinition.description ?? '';
    // 实现返回 'No files found'（见 workspace-tools 的 glob / grep）；
    // 描述若声称「空串」，模型会把它 split 成一个假文件名。
    expect(description).not.toContain('无匹配时为空串');
    expect(description).toContain('No files found');
    // 撞时间预算时追加的截断标记同样要对模型可见。
    expect(description).toContain('已达时间预算');
  });
});

/**
 * 日志超限：显式回报省略条数。
 *
 * 对应 DSH 的 `outputTruncated` 决策——截断是**展示层**限制，
 * 既不取消执行（那会打断已经发生的外部动作），也不得伪装成完整输出。
 * 静默丢弃最坏的后果不是「少看到几行」，而是模型据此断言「日志里没有报错」。
 */
describe('run_code 日志截断', () => {
  it('超限时保留前 N 条并回报省略条数', async () => {
    const body = Array.from(
      { length: CODE_RUN_LOG_MAX_ENTRIES + 5 },
      (_unused, index) => `console.log('line-${index}');`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({ code: `${body}\nreturn 'ok';`, executeNestedTool: makeEchoExecutor([]) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    expect(output.logs).toHaveLength(CODE_RUN_LOG_MAX_ENTRIES);
    expect(output.logsTruncated).toBe(5);
  });

  it('未超限时省略条数为 0', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: "console.log('a');\nconsole.log('b');\nreturn 1;",
        executeNestedTool: makeEchoExecutor([]),
      }),
    );

    expect(readOutput(result).logs).toHaveLength(2);
    expect(readOutput(result).logsTruncated).toBe(0);
  });
});

/**
 * 执行基底可替换（capability seam）。
 *
 * 注入一个假基底，断言 handler 真的把执行交给了它——这是「分层没有绕过」的唯一证据。
 * 同时断言宿主全局被原样透传：将来换成独立进程基底时，要靠这份对象序列化过去，
 * 如果 handler 偷偷在内部另造一份 tools 代理，换基底就会静默失效。
 */
describe('run_code 执行基底可替换', () => {
  afterEach(() => {
    resetCodeRuntimeProvider();
  });

  it('注入假基底后由它执行，且宿主全局被透传', async () => {
    const seen: { code: string; globals: Record<string, unknown>; timeoutMs: number } = {
      code: '',
      globals: {},
      timeoutMs: 0,
    };
    setCodeRuntimeProvider({
      id: 'fake',
      isSecurityBoundary: true,
      run: async (input) => {
        seen.code = input.code;
        seen.globals = { ...input.globals };
        seen.timeoutMs = input.timeoutMs;
        return { value: { from: 'fake-provider' } };
      },
    });

    const executed: string[] = [];
    const result = await handleCodeRunTool(
      makeCtx({
        code: 'return 1;',
        timeoutMs: 1234,
        executeNestedTool: makeEchoExecutor(executed),
      }),
    );

    expect(readOutput(result).result).toEqual({ from: 'fake-provider' });
    expect(seen.code).toBe('return 1;');
    expect(seen.timeoutMs).toBe(1234);
    expect(typeof seen.globals['tools']).toBe('object');
    expect(typeof seen.globals['console']).toBe('object');
    // 假基底不调 tools，因此一次子调用都不该发生。
    expect(executed).toEqual([]);
  });

  it('假基底返回 error 时结论落成失败态（与内置基底同口径）', async () => {
    setCodeRuntimeProvider({
      id: 'fake',
      isSecurityBoundary: true,
      run: async () => ({ error: 'boom from fake' }),
    });

    const result = await handleCodeRunTool(
      makeCtx({ code: 'return 1;', executeNestedTool: makeEchoExecutor([]) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.result).toEqual({ error: 'boom from fake' });
  });
});

/**
 * 预算分档：只读工具另有额度，有副作用的保持保守上限。
 *
 * 背景：扫 500 个文件需要 500 次 `read`，而统一上限是 50 —— PTC 在最需要它的场景
 * 直接不可用。只读工具幂等（重放安全），给它更宽的额度是安全的。
 */
describe('run_code 调用额度分档', () => {
  it('只读工具不受 50 次上限限制', async () => {
    const executed: string[] = [];
    const body = Array.from(
      { length: 60 },
      (_unused, index) => `await tools.read({ path: 'f${index}.ts' });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({ code: `${body}\nreturn 'ok';`, executeNestedTool: makeEchoExecutor(executed) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    expect(output.totalCalls).toBe(60);
    // 60 次都真的执行了（没有被上限拦下）。
    expect(executed).toHaveLength(60);
  });

  it('未登记的工具仍按有副作用封顶（fail-closed，不继承只读额度）', async () => {
    const executed: string[] = [];
    const body = Array.from(
      { length: 51 },
      (_unused, index) => `await tools.echo({ value: 'v${index}' });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({ code: `${body}\nreturn 'ok';`, executeNestedTool: makeEchoExecutor(executed) }),
    );

    expect(readOutput(result).ok).toBe(false);
    expect(executed).toHaveLength(50);
  });

  it('只读与有副作用的额度互不占用', async () => {
    const executed: string[] = [];
    // 50 次 echo（用满副作用额度）+ 50 次 read（只读额度内）要好使；
    // 若两者共用一个计数器，这一步会在第 51 次就抛。
    const readBody = Array.from(
      { length: 50 },
      (_unused, index) => `await tools.read({ path: 'f${index}.ts' });`,
    ).join('\n');
    const echoBody = Array.from(
      { length: 50 },
      (_unused, index) => `await tools.echo({ value: 'v${index}' });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({
        code: `${echoBody}\n${readBody}\nreturn 'ok';`,
        executeNestedTool: makeEchoExecutor(executed),
      }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    expect(output.totalCalls).toBe(100);
    expect(executed).toHaveLength(100);
  });

  it('明细超过上限时封顶并回报省略条数', async () => {
    const total = CODE_RUN_MAX_CALL_RECORDS + 10;
    const body = Array.from(
      { length: total },
      (_unused, index) => `await tools.read({ path: 'f${index}.ts' });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({ code: `${body}\nreturn 'ok';`, executeNestedTool: makeEchoExecutor([]) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    // 总量仍是真实的 210 —— 封顶只砍明细，不改事实。
    expect(output.totalCalls).toBe(total);
    expect(output.calls).toHaveLength(CODE_RUN_MAX_CALL_RECORDS);
    expect(output.callsTruncated).toBe(10);
  });

  it('未超上限时明细完整、省略条数为 0', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.read({ path: 'a.ts' });\nawait tools.read({ path: 'b.ts' });\nreturn 1;",
        executeNestedTool: makeEchoExecutor([]),
      }),
    );
    const output = readOutput(result);

    expect(output.calls).toHaveLength(2);
    expect(output.callsTruncated).toBe(0);
  });
});

/**
 * D1 缓解：副作用参数必须确定的规则必须在**模型能读到的地方**。
 *
 * 重放靠「工具名 + 参数指纹」识别同一次调用；参数带时间戳/随机数时指纹每次都变，
 * 已完成的副作用会被当成新调用再做一遍。这条不是提示，是安全约束。
 */
describe('run_code 副作用参数确定性约束', () => {
  it('工具描述写明参数必须确定', () => {
    expect(codeRunToolDefinition.description).toContain('副作用调用的参数必须确定');
    expect(codeRunToolDefinition.description).toContain('参数指纹');
  });
});

/**
 * 影子探针的接线回归。
 *
 * 它**不是**功能测试：探针不改变任何执行行为。这里锁的是「接线还在」——
 * 撞审批后必须留下标记，否则线上跑一周也拿不到命中率，止损线形同虚设。
 */
describe('run_code parked-run 影子探针', () => {
  afterEach(() => {
    resetShadowMarkers();
  });

  it('撞审批后登记标记，同一 toolCallId 再次进入即命中并消费', async () => {
    resetShadowMarkers();
    const pendingExecutor = vi.fn(
      async ({ request }: { request: { toolCallId: string; toolName: string } }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: 'requires approval',
        isError: true,
        durationMs: 1,
        pendingPermissionRequestId: 'perm-shadow',
      }),
    );

    await handleCodeRunTool(
      makeCtx({
        code: "await tools.write({ path: 'a' }); return 1;",
        executeNestedTool: pendingExecutor,
      }),
    );

    expect(readShadowMarkerCount()).toBe(1);
    // 模拟恢复派发：同一 toolCallId 必须能命中，且**只能命中一次**（否则命中率虚高）。
    expect(consumePendingCodeRun('call-code')).toBe(true);
    expect(readShadowMarkerCount()).toBe(0);
    expect(consumePendingCodeRun('call-code')).toBe(false);
  });

  it('正常跑完的调用不留标记（避免把普通调用算成命中）', async () => {
    resetShadowMarkers();

    const result = await handleCodeRunTool(
      makeCtx({ code: 'return 1;', executeNestedTool: makeEchoExecutor([]) }),
    );

    expect(readOutput(result).ok).toBe(true);
    expect(readShadowMarkerCount()).toBe(0);
  });
});

/**
 * 失败分类（正交枚举）。
 *
 * 目的是让模型能**分流处理**：超时去放宽预算、代码抛错去改代码、额度用尽改用 batch、
 * 等审批就等着别重写。这些动作彼此矛盾，靠读一句自由文本猜不出来。
 */
describe('run_code 失败分类', () => {
  it('程序抛错 → exception', async () => {
    const result = await handleCodeRunTool(
      makeCtx({ code: "throw new Error('boom');", executeNestedTool: makeEchoExecutor([]) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('exception');
    expect(output.failure?.message).toContain('boom');
  });

  it('同步死循环 → timeout（不是 exception）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({ code: 'while (true) {}', timeoutMs: 50, executeNestedTool: makeEchoExecutor([]) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('timeout');
  });

  it('子调用等审批 → pending-approval（暂停，不是失败）', async () => {
    const pendingExecutor = vi.fn(
      async ({ request }: { request: { toolCallId: string; toolName: string } }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: 'requires approval',
        isError: true,
        durationMs: 1,
        pendingPermissionRequestId: 'perm-kind',
      }),
    );

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.write({ path: 'a' }); return 1;",
        executeNestedTool: pendingExecutor,
      }),
    );
    const output = readOutput(result);

    expect(result?.pendingPermissionRequestId).toBe('perm-kind');
    expect(output.failure?.kind).toBe('pending-approval');
  });

  it('子调用额度用尽 → call-limit', async () => {
    const body = Array.from(
      { length: 51 },
      (_unused, index) => `await tools.echo({ value: 'v${index}' });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({ code: `${body}\nreturn 'ok';`, executeNestedTool: makeEchoExecutor([]) }),
    );

    expect(readOutput(result).failure?.kind).toBe('call-limit');
  });

  it('调用禁止的子工具 → blocked-tool', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.call('batch', { tool_calls: [] }); return 1;",
        executeNestedTool: makeEchoExecutor([]),
      }),
    );

    expect(readOutput(result).failure?.kind).toBe('blocked-tool');
  });

  it('返回值不可序列化 → invalid-output（程序跑完但结论读不出来）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: 'const o = {}; o.self = o; return o;',
        executeNestedTool: makeEchoExecutor([]),
      }),
    );
    const output = readOutput(result);

    // 关键：不能是「ok: true 但结论为空壳」——那比直接报错更误导。
    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('invalid-output');
  });

  it('成功时不带 failure 字段', async () => {
    const result = await handleCodeRunTool(
      makeCtx({ code: 'return { count: 2 };', executeNestedTool: makeEchoExecutor([]) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    expect(output.failure).toBeUndefined();
  });
});

describe('D1 序号化：副作用按位置复用', () => {
  it('参数不确定（Date.now）时不再重复执行副作用', async () => {
    const executed: string[] = [];
    // 上一次执行用的时间戳；这次重放时 Date.now() 必然给出另一个值，
    // 指纹因此永远对不上 —— 这正是修复前「文件被写两遍」的成因。
    const priorStamp = 1000;
    const priorParameters = { path: 'out.txt', content: priorStamp };
    const executionContext: SandboxExecutionContext = {
      resumeSideEffectCalls: [
        {
          ordinal: 0,
          tool: 'write',
          identity: buildSubCallIdentity('write', priorParameters),
          output: 'done:1000',
          isError: false,
        },
      ],
      // 真实注入里两份记忆会同时存在；指纹那份对不上，序号那份才对。
      resumeCompletedSubCalls: [
        {
          identity: buildSubCallIdentity('write', priorParameters),
          output: { preview: 'done:1000', isError: false },
          isError: false,
        },
      ],
    };

    const result = await handleCodeRunTool(
      makeCtx({
        code: "const stamp = Date.now(); await tools.write({ path: 'out.txt', content: stamp }); return 1;",
        executeNestedTool: makeEchoExecutor(executed),
        executionContext,
      }),
    );
    const output = readOutput(result);

    // 核心断言：副作用一次都不能再执行。
    expect(executed).toEqual([]);
    expect(output.calls[0]).toMatchObject({ tool: 'write', resumed: true, status: 'completed' });
    // 复用的是上次的产出，不是本次重新生成的。
    expect(output.calls[0]?.preview).toBe('done:1000');
    // 序号复用后把池里那条也取走了，因此不该被误判成「重放不一致」。
    expect(output.failure).toBeUndefined();
    expect(output.replayDivergence).toBeUndefined();
  });

  it('同一副作用序号换了工具时中止，不猜也不执行', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      resumeSideEffectCalls: [
        {
          ordinal: 0,
          tool: 'write',
          identity: buildSubCallIdentity('write', { value: 'a' }),
          output: 'done',
          isError: false,
        },
      ],
    };

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.edit({ path: 'a' }); return 1;",
        executeNestedTool: makeEchoExecutor(executed),
        executionContext,
      }),
    );
    const output = readOutput(result);

    // 结构变了就不能继续：把 edit 当成 write 跳过会让文件没被改而无人察觉。
    expect(executed).toEqual([]);
    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('replay-divergence');
    expect(result?.isError).toBe(true);
  });

  it('只读调用不占副作用序号，也不按序号复用（要拿最新数据）', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      resumeSideEffectCalls: [
        {
          ordinal: 0,
          tool: 'write',
          identity: buildSubCallIdentity('write', { value: 'a' }),
          output: 'done',
          isError: false,
        },
      ],
    };

    const result = await handleCodeRunTool(
      makeCtx({
        code: "const c = await tools.read({ value: 'r' }); await tools.write({ value: 'w' }); return c;",
        executeNestedTool: makeEchoExecutor(executed),
        executionContext,
      }),
    );
    const output = readOutput(result);

    // read 真的执行了（否则模型会拿着上次的旧内容继续推理）。
    expect(executed).toEqual(['r']);
    // write 命中序号 0 被跳过。
    expect(executed).not.toContain('w');
    expect(output.calls.find((call) => call.tool === 'write')).toMatchObject({ resumed: true });
  });

  it('审批点之后的副作用调用（序号超出上次范围）正常执行', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      resumeSideEffectCalls: [
        {
          ordinal: 0,
          tool: 'write',
          identity: buildSubCallIdentity('write', { value: 'a' }),
          output: 'done',
          isError: false,
        },
      ],
    };

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.write({ value: 'a' }); await tools.write({ value: 'b' }); return 1;",
        executeNestedTool: makeEchoExecutor(executed),
        executionContext,
      }),
    );
    const output = readOutput(result);

    // 第一次跳过（上次做过），第二次真跑（上次没走到）。
    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain('b');
    expect(output.failure).toBeUndefined();
  });
});

describe('重放时恢复落盘真值', () => {
  it('指纹路径：命中落盘就把原对象交回脚本，而不是预览', async () => {
    const executed: string[] = [];
    const executionContext: SandboxExecutionContext = {
      resumeCompletedSubCalls: [
        {
          identity: buildSubCallIdentity('read', { value: 'x' }),
          // 网关从落盘读回后的形状：preview 是给模型看的截断版，full 是真值。
          output: {
            preview: 'head…',
            isError: false,
            full: { kind: 'json', value: { c: 'FULL' } },
          },
          isError: false,
        },
      ],
    };

    const result = await handleCodeRunTool(
      makeCtx({
        code: "const r = await tools.read({ value: 'x' }); return r;",
        executeNestedTool: makeEchoExecutor(executed),
        executionContext,
      }),
    );
    const output = readOutput(result);

    expect(executed).toEqual([]);
    // 关键：拿到的是对象本身，不是 { __resumed, preview } 那个壳。
    expect(output.result).toEqual({ c: 'FULL' });
    // 落盘命中不算降级。
    expect(output.degradedCalls).toBe(0);
  });

  it('序号路径：副作用复用时同样恢复真值', async () => {
    const executed: string[] = [];
    const parameters = { value: 'w' };
    const identity = buildSubCallIdentity('write', parameters);
    const executionContext: SandboxExecutionContext = {
      resumeSideEffectCalls: [
        { ordinal: 0, tool: 'write', identity, output: 'done:w', isError: false },
      ],
      resumeCompletedSubCalls: [
        {
          identity,
          output: {
            preview: 'head…',
            isError: false,
            full: { kind: 'json', value: { ok: 'FULL' } },
          },
          isError: false,
        },
      ],
    };

    const result = await handleCodeRunTool(
      makeCtx({
        code: "const r = await tools.write({ value: 'w' }); return r;",
        executeNestedTool: makeEchoExecutor(executed),
        executionContext,
      }),
    );
    const output = readOutput(result);

    expect(executed).toEqual([]);
    expect(output.result).toEqual({ ok: 'FULL' });
    expect(output.degradedCalls).toBe(0);
  });
});
