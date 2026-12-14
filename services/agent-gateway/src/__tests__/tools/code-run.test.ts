import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODE_RUN_ADMIN_TOOL_CALLS,
  CODE_RUN_CALL_PREVIEW_CHARS,
  CODE_RUN_FILE_DIFF_MAX_FILES,
  CODE_RUN_LOG_MAX_ENTRIES,
  CODE_RUN_MAX_CALL_RECORDS,
  CODE_RUN_MAX_CODE_CHARS,
  CODE_RUN_MAX_TOOL_CALLS,
  CODE_RUN_REINDEX_TOOL_CALLS,
  CODE_RUN_RESULT_MAX_CHARS,
  codeRunToolDefinition,
} from '../../tools/code-tools.js';
import type { FileDiffContent } from '@openAwork/shared';
import { SLIM_DIFF_TEXT_MAX_CHARS } from '@openAwork/shared';
import {
  buildModifiedFilesSummaryContent,
  collectFileDiffsFromToolOutput,
  mergeFileDiffs,
  traceFileDiffs,
} from '../../tools/modified-files-summary.js';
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
import {
  readCodeRunResult,
  codeRunResultSpillKey,
} from '../../tools/sandbox/sub-call-output-spill.js';
import { resolveToolOutputSpillPath } from '../../tools/tool-output-spill.js';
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
  /** 结论被裁剪时的原始字符数（未裁剪时缺席）。 */
  resultTruncated?: number;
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
  /** 子调用改过的文件（由 handler 挂上来供路由层采集，见 `CODE_RUN_FILE_DIFF_MAX_FILES`）。 */
  diffs?: Array<{ file: string; before: string; after: string }>;
  /** 因封顶 / 文本预算未带 diff 的文件数。 */
  fileDiffsTruncated?: number;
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
  listAvailableSubTools?: SandboxHandlerContext['listAvailableSubTools'];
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
    listAvailableSubTools: input.listAvailableSubTools,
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

  it('edit 的 preview 摘要化 before / after，让 path 与改动内容进得去', async () => {
    // 真实形状：`edit` 返回整份 before / after，且 `before` 排在首位。不摘要化时
    // 300 字符预算被它吃光，界面与模型看到的都是「改动前那段文件的开头」。
    const fullBefore = '/** 文件头部注释 */\n'.repeat(200);
    const fullAfter = '/** 改过的文件头部 */\n'.repeat(200);
    const executeNestedTool = vi.fn(
      async ({ request }: { request: { toolCallId: string; toolName: string } }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: {
          before: fullBefore,
          after: fullAfter,
          path: 'apps/web/src/components/layout/fusion/FusionSidebar.tsx',
          oldString: 'const compactViewport = false;',
          newString: 'const compactViewport = true;',
        },
        isError: false,
        durationMs: 12,
      }),
    );

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.edit({ path: 'a.tsx' }); return 1;",
        executeNestedTool,
      }),
    );
    const preview = readOutput(result).calls?.[0]?.preview ?? '';

    // 文件路径与真正的改动必须可见 —— 那才是用户（和模型）要找的东西。
    expect(preview).toContain('FusionSidebar.tsx');
    expect(preview).toContain('compactViewport = true');
    // 「有 before 这个字段」的事实保留，但不铺内容。用正则匹配格式而不是手算
    // 字符数：断言要守的是「摘要在不在这里」，不是某个具体长度。
    expect(preview).toMatch(/\[\d+ 字符，预览已略\]/);
    expect(preview).not.toContain('文件头部注释');
  });

  it('bash 的 preview 把 command 挡在预算外，exitCode 与 output 必须可见', async () => {
    // 真实形状（2026-12-02 排障）：`BashExecutionResult` 的键顺序是
    // command → description → cwd → exitCode → kind → output。一条带 4 个长路径的
    // grep，光 `command` 就超过 300 字符预算——不重排时模型看到的只有命令回显，
    // exitCode 与真正有用的 stdout 一个字节都进不去。
    const longCommand =
      'grep -n -B6 -A4 "isSoldCountVisible" ' +
      [
        'src/frontend/src/pages/seller/components/node-form/utils/defaultValues.ts',
        'src/frontend/src/pages/seller/components/nodePayload.ts',
        'src/frontend/src/pages/seller/components/nodeFormSchema.ts',
        'src/frontend/src/pages/seller/components/node-form/types.ts',
        'src/frontend/src/pages/seller/components/node-form/sections/PricingSection.tsx',
      ].join(' ');
    expect(longCommand.length).toBeGreaterThan(CODE_RUN_CALL_PREVIEW_CHARS);

    const executeNestedTool = vi.fn(
      async ({ request }: { request: { toolCallId: string; toolName: string } }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: {
          command: longCommand,
          description: 'front defaults',
          cwd: '/home/await/project/AILinkMarket',
          exitCode: 2,
          kind: 'exit',
          output: 'defaultValues.ts:60:  isSoldCountVisible: true,',
          truncated: false,
        },
        isError: true,
        durationMs: 123,
      }),
    );

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.bash({ command: 'grep ...' }); return 1;",
        executeNestedTool,
      }),
    );
    const output = readOutput(result);
    const preview = output.calls?.[0]?.preview ?? '';

    // 决定性信息必须进得去：退出码 + stdout。
    expect(preview).toContain('"exitCode":2');
    expect(preview).toContain('isSoldCountVisible: true');
    // 命令回显必须让位 —— 模型自己知道它传了什么命令。
    expect(preview).not.toContain('grep -n -B6');

    // 错误消息是模型看到失败细节的**唯一**出口，必须享受同一份重排。
    // 取原始 error 字符串而不是 `JSON.stringify(output.result)`：后者会把引号
    // 二次转义成 `\"exitCode\"`，断言看起来失败、实际行为是对的。
    const failureText = String((output.result as { error?: unknown }).error);
    expect(failureText).toContain('工具 bash 返回错误');
    expect(failureText).toContain('"exitCode":2');
    expect(failureText).toContain('isSoldCountVisible: true');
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

  it('模型可见名（AskUserQuestion）同样被禁止 —— 清单登记的是规范名', async () => {
    // 漏洞回归守卫：`CODE_RUN_DISALLOWED` 登记 `question`，而模型在代码里写的是
    // 可见名 `AskUserQuestion`（`tool-visible-names.ts` 的 override）。
    // 判定若直接 `Set.has(tool)` 就返回 false —— 禁止静默失效、调用真的派发出去。
    const executeNestedTool = makeEchoExecutor([]);
    const result = await handleCodeRunTool(
      makeCtx({
        code: 'await tools.AskUserQuestion({ questions: [] }); return 1;',
        executeNestedTool,
      }),
    );
    const output = readOutput(result);

    expect(output.failure?.kind).toBe('blocked-tool');
    expect(executeNestedTool).not.toHaveBeenCalled();
  });

  it('subagent / task / plan mode 被拒，理由各自准确', async () => {
    const cases: Array<{ code: string; expectInMessage: string }> = [
      // 子代理：几分钟 vs 120s 预算 → 必然超时
      { code: "await tools.subagent({ prompt: 'x' }); return 1;", expectInMessage: '120s' },
      {
        code: "await tools.task({ prompt: 'x' }); return 1;",
        expectInMessage: 'run_in_background',
      },
      // 计划模式：改会话 metadata，UI 无可追溯的工具卡
      { code: 'await tools.EnterPlanMode({}); return 1;', expectInMessage: 'metadata' },
      { code: 'await tools.ExitPlanMode({}); return 1;', expectInMessage: 'metadata' },
    ];

    for (const testCase of cases) {
      const executeNestedTool = makeEchoExecutor([]);
      const result = await handleCodeRunTool(makeCtx({ code: testCase.code, executeNestedTool }));
      const output = readOutput(result);

      expect(output.failure?.kind, testCase.code).toBe('blocked-tool');
      expect(output.failure?.message, testCase.code).toContain(testCase.expectInMessage);
      // 关键：被拒的调用不得真的派发（子代理会起一个真会话、plan mode 会改会话状态）。
      expect(executeNestedTool, testCase.code).not.toHaveBeenCalled();
    }
  });

  it('单主参数映射：tools.read("a.ts") 等价于 tools.read({ path })', async () => {
    // 旧实现把非对象一律当空参数，`tools.read('a.ts')` 会变成 `read({})` 并报
    // 「path: Required」—— 错误信息指向「你忘了传 path」，真实原因是「你把参数
    // 直接传了」。模型通常要试错一两轮才学会。
    const seen: Array<Record<string, unknown>> = [];
    const result = await handleCodeRunTool(
      makeCtx({
        code: "const r = await tools.read('a.ts'); return r;",
        executeNestedTool: async ({
          request,
        }: {
          request: { toolCallId: string; toolName: string; rawInput: unknown };
        }) => {
          seen.push(request.rawInput as Record<string, unknown>);
          return {
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            output: { path: 'a.ts', content: 'hi', truncated: false },
            isError: false,
            durationMs: 1,
          };
        },
      }),
    );

    expect(readOutput(result).ok).toBe(true);
    // `read` 还会被注入 `full: true`（整篇读回），所以只断言 path 被映射过去。
    expect(seen[0]).toMatchObject({ path: 'a.ts' });
  });

  it('多字段工具不做字符串映射（write 的字符串被丢掉，交给它自己报缺参）', async () => {
    const seen: Array<Record<string, unknown>> = [];
    await handleCodeRunTool(
      makeCtx({
        code: "await tools.write('a.ts'); return 1;",
        executeNestedTool: async ({
          request,
        }: {
          request: { toolCallId: string; toolName: string; rawInput: unknown };
        }) => {
          seen.push(request.rawInput as Record<string, unknown>);
          return {
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            output: { ok: true },
            isError: false,
            durationMs: 1,
          };
        },
      }),
    );

    // `write` 需要 path + content 两个字段，把字符串塞进 path 只会掩盖真正的缺参错误。
    expect(seen[0]).toEqual({});
  });

  it('tools 自省：Object.keys 与 in 能看到可用子工具，且不含禁止项', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: [
          'const keys = Object.keys(tools);',
          'return {',
          '  hasRead: keys.includes("read"),',
          '  hasCall: keys.includes("call"),',
          '  hasBatch: keys.includes("batch"),',
          '  inRead: "read" in tools,',
          '  inBatch: "batch" in tools,',
          '  count: keys.length,',
          '};',
        ].join('\n'),
        executeNestedTool: makeEchoExecutor([]),
        listAvailableSubTools: () => ['read', 'glob', 'grep'],
      }),
    );

    expect(readOutput(result).result).toEqual({
      hasRead: true,
      // `call` 是唯一能传「动态工具名」的入口，必须出现在列表里
      hasCall: true,
      hasBatch: false,
      inRead: true,
      inBatch: false,
      count: 4,
    });
  });

  it('未注入 listAvailableSubTools 时自省为空（不报错，仍可直接调用）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: 'return { keys: Object.keys(tools), hasCall: "call" in tools };',
        executeNestedTool: makeEchoExecutor([]),
      }),
    );

    expect(readOutput(result).result).toEqual({ keys: ['call'], hasCall: true });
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

  /**
   * Bun/JSC 的 `error.message` 只有一句描述，没有行号也没有堆栈。模型拿到它只能
   * 整段重读自己写的代码去猜——而 `run_code` 通常是一段几十行的编排脚本，猜错一次
   * 就是整段重跑（2026-12-01 排障现场：`TypeError: undefined is not an object
   * (evaluating 'JSON.stringify(v).length')`，完全看不出是哪一行）。
   *
   * 锁两件事：① 抛错时把栈里的 `run_code.js:LINE:COL` 换算成「模型提交的第几行」
   * （包装头 `(async () => {` 占 1 行，必须减掉，否则模型按报的行号改会改错行）；
   * ② 超时这类**宿主**错误不得编造位置——它的栈里没有落在用户代码上的帧。
   */
  it('程序抛错时错误里带用户代码位置，宿主错误不编造位置', async () => {
    const failing = await handleCodeRunTool(
      makeCtx({
        code: [
          'const obj = { ok: 1, missing: undefined };',
          'let total = 0;',
          'for (const [, v] of Object.entries(obj)) {',
          '  total += JSON.stringify(v).length;',
          '}',
          'return { total };',
        ].join('\n'),
        timeoutMs: 1000,
        executeNestedTool: makeEchoExecutor([]),
      }),
    );
    const failed = readOutput(failing);
    expect(failed.ok).toBe(false);
    expect(failed.failure?.kind).toBe('exception');
    const errorText = String((failed.result as { error?: unknown }).error);
    // 抛错的是提交代码的第 4 行（`total += JSON.stringify(v).length;`）。
    //
    // 只断言行号，**不断言 message 的措辞**：Bun/JSC 给的是
    // `undefined is not an object (evaluating 'JSON.stringify(v).length')`，
    // Node/V8 给的是 `Cannot read properties of undefined (reading 'length')`
    // ——同一处错误在两种运行时下的文本完全不同，拿它当断言会让用例只在
    // 其中一边通过（vitest 跑在 Node，生产跑 Bun）。
    expect(errorText).toContain('第 4 行');

    const timedOut = await handleCodeRunTool(
      makeCtx({ code: 'while (true) {}', timeoutMs: 50, executeNestedTool: makeEchoExecutor([]) }),
    );
    const timedOutError = String((readOutput(timedOut).result as { error?: unknown }).error);
    expect(timedOutError).toContain('timed out');
    expect(timedOutError).not.toContain('位置');
  });

  /**
   * 预算到点时 `callCount` 已经 +1，而 `settle` 只在子调用**返回后**才 push 记录，
   * 且宿主侧的调用并不会随沙箱一起取消。不把在途调用补进 `calls`，模型看到的就是
   * 「总共 1 次 / 明细为空」——它会以为什么都没发生，重试时把 `write` / `bash`
   * 再做一遍。这里同时锁住「回执快照」：迟到结算不得改写已经返回的结果。
   */
  it('超时中止时仍在执行的子调用落成 aborted，totalCalls 与 calls 保持对得上', async () => {
    let release: (() => void) | undefined;
    const hanging = new Promise<void>((resolve) => {
      release = resolve;
    });

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.bash({ command: 'sleep 9' }); return 'done';",
        timeoutMs: 50,
        executeNestedTool: async ({
          request,
        }: {
          request: { toolCallId: string; toolName: string };
        }) => {
          await hanging;
          return {
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            output: 'late',
            isError: false,
            durationMs: 1,
          };
        },
      }),
    );
    const output = readOutput(result);

    expect(output.failure?.kind).toBe('timeout');
    expect(output.totalCalls).toBe(1);
    expect(output.calls).toHaveLength(1);
    expect(output.calls[0]).toMatchObject({ tool: 'bash', status: 'aborted', isError: true });
    expect(output.calls[0]?.preview).toContain('未结算');
    expect(output.calls[0]?.preview).toContain('副作用可能已发生');

    // 迟到的结算不得改写已返回的回执（同一份结果不能随时序变化）。
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(output.calls).toHaveLength(1);
    expect(output.calls[0]?.status).toBe('aborted');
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
 * 执行环境必须在**模型能读到的地方**说明。
 *
 * 沙箱是独立 realm，`process` / `require` / `fetch` / `Buffer` 一律不存在
 * （`handlers/code.ts` 只注入 `tools` / `console` / 计时器）。实测现场：模型想把
 * grep 输出里的绝对路径前缀去掉，写了 `process?.cwd?.()`，直接 `ReferenceError`，
 * 前面 4 次只读子调用白跑、整段脚本作废。这类失败**无法从错误文案反推出环境里没有
 * process**，只能靠描述提前告知，并同时给出可行替代。
 */
describe('run_code 执行环境说明', () => {
  it('描述写明沙箱里没有 process，并给出取工作目录的替代写法', () => {
    const description = codeRunToolDefinition.description ?? '';
    expect(description).toContain('执行环境');
    expect(description).toContain('process.cwd()');
    expect(description).toContain('ReferenceError');
    // 只说「不能用」不够：必须给出可行路径，否则模型会改去猜下一个宿主全局。
    expect(description).toContain('pwd');
  });
});

/**
 * 沙箱里没有宿主全局时，**错误文案**要给出可行替代。
 *
 * 工具描述已经写明环境（见上一组用例），但模型未必读；错误文案是第二次机会。
 * 现场（2026-12-02 排障包）：模型想把 grep 输出里的绝对路径前缀去掉，写了
 * `process?.cwd?.()`，直接 `ReferenceError`，前面 4 次只读子调用白跑、整段脚本作废。
 */
describe('run_code 宿主全局缺失的错误提示', () => {
  it('引用 process 时保留原始错误并追加沙箱环境说明', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: 'const root = process.cwd();\nreturn root;',
        executeNestedTool: makeEchoExecutor([]),
      }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('exception');
    const message = output.failure?.message ?? '';
    // 原始错误必须保留：模型据此知道是哪个全局缺失。
    expect(message).toContain('process');
    expect(message).toContain('沙箱里没有');
    expect(message).toContain('tools.bash');
  });

  it('普通变量拼错不追加环境说明（避免把模型引向错误方向）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: 'return totallyMisspelledVariable;',
        executeNestedTool: makeEchoExecutor([]),
      }),
    );
    const message = readOutput(result).failure?.message ?? '';

    expect(message).toContain('totallyMisspelledVariable');
    expect(message).not.toContain('沙箱里没有');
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

  it('明细超过完整档后降级成元数据保底（不丢条目）', async () => {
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
    // 总量仍是真实的 210 —— 封顶只砍明细正文，不改事实。
    expect(output.totalCalls).toBe(total);
    // 前 200 条是完整记录（带 preview），其余 10 条降级成元数据但**仍保留**：
    // 用户要能看到「第 201 次跑了什么」，而不是只剩一个省略数字。
    expect(output.calls).toHaveLength(total);
    expect(output.callsTruncated).toBe(0);
    expect(output.calls[0]!.preview).not.toContain('明细超出上限');
    expect(output.calls[CODE_RUN_MAX_CALL_RECORDS]!.preview).toContain('明细超出上限');
    // 降级记录仍带 tool / status，足以审计。
    expect(output.calls[CODE_RUN_MAX_CALL_RECORDS]!.tool).toBe('read');
    expect(output.calls[CODE_RUN_MAX_CALL_RECORDS]!.status).toBe('completed');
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

  /**
   * 管理类工具的专项额度。
   *
   * 动机：50 次副作用额度对 `write` / `bash` 是合理的（PTC 的主力就是批量改文件、
   * 跑命令），但对管理类工具意味着**一次 run_code 能建 50 个定时任务**。审批是逐个
   * 走的，所以不是越权，但事后回看只看到一条 run_code，审计粒度被放大了。
   */
  it('管理类工具另有 5 次专项上限，超出部分不再执行', async () => {
    const executed: string[] = [];
    const body = Array.from(
      { length: CODE_RUN_ADMIN_TOOL_CALLS + 1 },
      (_unused, index) => `await tools.schedule_manage({ action: 'list', n: ${index} });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({ code: `${body}\nreturn 'ok';`, executeNestedTool: makeEchoExecutor(executed) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('call-limit');
    expect(output.failure?.message).toContain(`${CODE_RUN_ADMIN_TOOL_CALLS} 次管理类`);
    // 额度是「放宽」的反面：超出那一次必须真的没派发，而不是只记一笔警告。
    expect(executed).toHaveLength(CODE_RUN_ADMIN_TOOL_CALLS);
  });

  it('codegraph_index 限 1 次（整库级重操作不能进循环）', async () => {
    const executed: string[] = [];
    // 单次就可能跑几十秒；50 次额度挡不住 `for (...) await tools.codegraph_index()`。
    const body = Array.from(
      { length: CODE_RUN_REINDEX_TOOL_CALLS + 1 },
      (_unused, index) => `await tools.codegraph_index({ force: ${index === 1} });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({ code: `${body}\nreturn 'ok';`, executeNestedTool: makeEchoExecutor(executed) }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('call-limit');
    expect(output.failure?.message).toContain(`${CODE_RUN_REINDEX_TOOL_CALLS} 次重索引`);
    expect(executed).toHaveLength(CODE_RUN_REINDEX_TOOL_CALLS);
  });

  it('管理类调用同时占用副作用总账（不是独立的第三本账）', async () => {
    const executed: string[] = [];
    // 用满 5 次管理类专项，再发 46 次普通副作用：总账 50 会在第 46 次 echo 处拦住。
    // 若管理类不占总账，这里会跑满 51 次 —— 「5 管理 + 50 bash = 55」超出原设计。
    const adminBody = Array.from(
      { length: CODE_RUN_ADMIN_TOOL_CALLS },
      (_unused, index) => `await tools.memory_manage({ action: 'list', n: ${index} });`,
    ).join('\n');
    const echoBody = Array.from(
      { length: CODE_RUN_MAX_TOOL_CALLS - CODE_RUN_ADMIN_TOOL_CALLS + 1 },
      (_unused, index) => `await tools.echo({ value: 'v${index}' });`,
    ).join('\n');

    const result = await handleCodeRunTool(
      makeCtx({
        code: `${adminBody}\n${echoBody}\nreturn 'ok';`,
        executeNestedTool: makeEchoExecutor(executed),
      }),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('call-limit');
    // 总账错误必须说「有副作用」，不能把管理类的档位名摄到总账上（那会让模型
    // 以为「管理类额度还有剩」而反复重试同一个写法）。
    expect(output.failure?.message).toContain(`${CODE_RUN_MAX_TOOL_CALLS} 次有副作用`);
    expect(executed).toHaveLength(CODE_RUN_MAX_TOOL_CALLS);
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

  it('question 被拒绝，且给出「独立续跑」的原因而不是「需要审批」', async () => {
    // 现场缺陷：`question` 挂起后由 `/questions/reply` → `resumeAnsweredQuestionRequest`
    // 续跑，它用 `payload.toolCallId` 直接回填 tool_result —— 而 run_code 的子调用 id
    // （`<run_code>:code:N`）在历史里没有对应的 tool_use，`blocked_tool_calls` 里登记的
    // 又是顶层 run_code，两边互不消费。所以这里必须直接拒绝，且**不能说成「等审批」**：
    // 说错原因会让模型照着「等批准」的指引重试，而那条路永远不会通。
    const executeNestedTool = makeEchoExecutor([]);
    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.question({ questions: [{ question: '选哪个？', header: 'x', options: [] }] }); return 1;",
        executeNestedTool,
      }),
    );
    const output = readOutput(result);

    expect(output.failure?.kind).toBe('blocked-tool');
    expect(output.failure?.message).toContain('question');
    expect(output.failure?.message).toContain('/questions/reply');
    // 不能落到「需要用户批准」这套说法上：那是权限审批的语义。
    expect(output.failure?.message).not.toContain('等待用户批准');
    // 关键：被拒绝的子调用**不得**真的派发出去（否则会创建一条真实的待回答提问）。
    expect(executeNestedTool).not.toHaveBeenCalled();
    expect(output.calls[0]?.status).toBe('skipped');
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
          // 用 `write` 而不是 `read`：`read` 未传 limit 时会被 run_code 注入
          // 行窗口上限（见「read 行窗口」那组用例），指纹因此与这里手写的不同。
          // 本用例只验证「指纹命中就还原真值」这条通用机制，不关心具体工具。
          identity: buildSubCallIdentity('write', { value: 'x' }),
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
        code: "const r = await tools.write({ value: 'x' }); return r;",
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

/**
 * `read` 的行窗口（2026-12 现场：3019 行文档只读了前 2000 行，`tools.write` 写回后
 * 后 1019 行整段消失）。
 *
 * 两个根因缺一不可：
 *   ① `read` 的默认窗口是 2000 行 —— 那是**模型视图**预算（`tool-output-truncator`
 *      的口径），而 run_code 的子结果不进上下文（只有 300 字符 preview 回传），
 *      在这里按 2000 行截断纯属误伤；
 *   ② `calls[].preview` 只取 `JSON.stringify` 的前 300 字符，而 `content` 排在
 *      `path` 之后、`truncated` / `totalLines` 之前 —— 截断事实被整个挤出预览，
 *      模型看到的只是一段「正常开头的正文」，于是以为读全了。
 */
describe('run_code 的 read 行窗口', () => {
  function makeReadExecutor(seen: Array<Record<string, unknown>>) {
    return vi.fn(
      async ({
        request,
      }: {
        request: { toolCallId: string; toolName: string; rawInput: unknown };
      }) => {
        seen.push(request.rawInput as Record<string, unknown>);
        return {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: {
            path: '/w/doc.md',
            content: 'line',
            truncated: false,
            lineStart: 1,
            lineEnd: 1,
            totalLines: 1,
          },
          isError: false,
          durationMs: 1,
        };
      },
    );
  }

  it('未传 limit 时注入 full（整篇读回，含单行不截断）', async () => {
    const seen: Array<Record<string, unknown>> = [];

    await handleCodeRunTool(
      makeCtx({
        code: "await tools.read({ path: '/w/doc.md' }); return 1;",
        executeNestedTool: makeReadExecutor(seen),
      }),
    );

    // 关键：注入的是 `full: true` 而不是一个很大的 limit。
    // limit 只管行数，单行截断由另一条限制独立控制 —— 「行数全了、某行被切成两半」
    // 写回去同样是静默损坏。
    expect(seen[0]).toMatchObject({ path: '/w/doc.md', full: true });
    expect(seen[0]).not.toHaveProperty('limit');
  });

  it('显式传 limit 时尊重调用方（不覆盖成整篇读）', async () => {
    const seen: Array<Record<string, unknown>> = [];

    await handleCodeRunTool(
      makeCtx({
        code: "await tools.read({ path: '/w/doc.md', limit: 20 }); return 1;",
        executeNestedTool: makeReadExecutor(seen),
      }),
    );

    expect(seen[0]).toMatchObject({ limit: 20 });
    expect(seen[0]).not.toHaveProperty('full');
  });

  it('显式传 full: false 时同样尊重（调用方主动要分页）', async () => {
    const seen: Array<Record<string, unknown>> = [];

    await handleCodeRunTool(
      makeCtx({
        code: "await tools.read({ path: '/w/doc.md', full: false }); return 1;",
        executeNestedTool: makeReadExecutor(seen),
      }),
    );

    expect(seen[0]).toMatchObject({ full: false });
  });

  it('非 read 子调用不注入 full', async () => {
    const seen: Array<Record<string, unknown>> = [];

    await handleCodeRunTool(
      makeCtx({
        code: "await tools.list({ path: '/w' }); return 1;",
        executeNestedTool: makeReadExecutor(seen),
      }),
    );

    expect(seen[0]).not.toHaveProperty('full');
  });

  it('read 被截断时把事实前置进 calls[].preview（否则模型看不到 totalLines）', async () => {
    const longContent = 'x'.repeat(CODE_RUN_CALL_PREVIEW_CHARS * 2);
    const executeNestedTool = vi.fn(
      async ({ request }: { request: { toolCallId: string; toolName: string } }) => ({
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: {
          path: '/w/doc.md',
          content: longContent,
          truncated: true,
          lineStart: 1,
          lineEnd: 2000,
          totalLines: 3019,
        },
        isError: false,
        durationMs: 1,
      }),
    );

    const result = await handleCodeRunTool(
      makeCtx({ code: "await tools.read({ path: '/w/doc.md' }); return 1;", executeNestedTool }),
    );
    const preview = readOutput(result).calls[0]?.preview ?? '';

    expect(preview).toContain('第 1–2000 行');
    expect(preview).toContain('共 3019 行');
    expect(preview).toContain('truncated=true');
    // 警告必须排在正文头部**之前** —— 放到后面会被 300 字符预览裁掉，
    // 那正是这条缺陷原来的形态（模型完全看不到截断事实）。
    expect(preview.indexOf('truncated=true')).toBeLessThan(preview.indexOf('xxxx'));
  });

  it('未截断时预览不带告警（不制造噪声）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.read({ path: '/w/doc.md' }); return 1;",
        executeNestedTool: makeReadExecutor([]),
      }),
    );

    expect(readOutput(result).calls[0]?.preview ?? '').not.toContain('truncated=true');
  });
});

/**
 * 结论超限的落盘通道。
 *
 * 20 000 字符以上的结论会被裁成「头部 + 提示」，网关同时把**完整序列化串**落盘，
 * 前端据此提供「查看完整结论」（`GET /sessions/:id/sub-call-results/:toolCallId`）。
 * 这里锁三件事：只有超限才落盘（未超限时写一份等于白花磁盘）、`resultTruncated`
 * 报的是**裁剪前**的长度、读取面能原样取回。
 */
describe('结论超限时落盘', () => {
  let dataDir = '';
  const PREVIOUS_DATA_DIR = process.env['OPENAWORK_DATA_DIR'];

  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'code-run-result-spill-'));
    process.env['OPENAWORK_DATA_DIR'] = dataDir;
  });

  afterAll(() => {
    if (PREVIOUS_DATA_DIR === undefined) {
      delete process.env['OPENAWORK_DATA_DIR'];
    } else {
      process.env['OPENAWORK_DATA_DIR'] = PREVIOUS_DATA_DIR;
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  // 两条用例共用同一个 `toolCallId`（`makeCtx` 固定成 `call-code`），不先清掉
  // 上一条的落盘，「未超限不落盘」会读到上一条写的文件而假失败。
  beforeEach(() => {
    const spillPath = resolveToolOutputSpillPath('session-1', codeRunResultSpillKey('call-code'));
    if (spillPath !== null) rmSync(spillPath, { force: true });
  });

  it('超过上限时裁结论、报原始字符数，并把全文落盘', async () => {
    const big = 'x'.repeat(CODE_RUN_RESULT_MAX_CHARS + 5_000);

    const result = await handleCodeRunTool(
      makeCtx({
        code: `return ${JSON.stringify(big)};`,
        executeNestedTool: makeEchoExecutor([]),
      }),
    );
    const output = readOutput(result);

    // 结论本体退化成「头部 + 提示」字符串，但类型仍是可读文本。
    expect(typeof output.result).toBe('string');
    expect(String(output.result)).toContain('结论已截断');
    // 报的是裁剪前的长度（序列化后 = 内容 + 2 个引号）。
    expect(output.resultTruncated).toBe(big.length + 2);

    const stored = readCodeRunResult({ sessionId: 'session-1', toolCallId: 'call-code' });
    expect(stored?.kind).toBe('json');
    // 取回的是**原始值**，不是被裁剪的头部。
    expect(stored?.value).toBe(big);
  });

  it('未超限时不落盘（读取面返回 null）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({ code: 'return { ok: 1 };', executeNestedTool: makeEchoExecutor([]) }),
    );
    const output = readOutput(result);

    expect(output.resultTruncated).toBeUndefined();
    expect(readCodeRunResult({ sessionId: 'session-1', toolCallId: 'call-code' })).toBeNull();
  });
});

/**
 * PTC 内的文件改动必须能被**路由层**采集到。
 *
 * 锁的是「run_code 顶层 output 与 `collectFileDiffsFromToolOutput` 的契约」：
 * 顶层少了 `filediff` / `diffs` / `files` 里任何一个，`routes/stream.ts` 就拿不到
 * diff → `session_file_diffs` 没有记录 → 会话里看不到「本轮修改了 N 个文件」、
 * 工具卡没有 diff、单文件撤回没有基线（`before_write` 备份白建一份）。
 *
 * 断言直接用采集函数本身，而不是手写字段名：将来契约变了，测试会跟着红。
 */
describe('run_code 把子调用的文件改动带回顶层 output', () => {
  /**
   * `write` / `edit` 的真实输出形状（`executeWorkspaceWriteFile` 的返回值）：
   * 顶层 `filediff` 带整份 `before` / `after` 与 `backupBeforeRef`。
   */
  const writeOutput = (input: {
    after: string;
    backupId?: string;
    before: string;
    file: string;
  }) => ({
    after: input.after,
    before: input.before,
    filediff: {
      file: input.file,
      before: input.before,
      after: input.after,
      additions: 1,
      deletions: 1,
      status: 'modified' as const,
      ...(input.backupId === undefined
        ? {}
        : { backupBeforeRef: { backupId: input.backupId, kind: 'before_write' as const } }),
    },
    path: input.file,
    success: true,
  });

  const staticExecutor = (output: unknown) =>
    vi.fn(async ({ request }: { request: { toolCallId: string; toolName: string } }) => ({
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output,
      isError: false,
      durationMs: 3,
    }));

  it('filediff 挂到 output.diffs，路由层采集得到（含备份引用）', async () => {
    const before = 'const a = 1;' + String.fromCharCode(10);
    const after = 'const a = 2;' + String.fromCharCode(10);

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.write({ path: 'a.ts', content: 'const a = 2;' }); return 1;",
        executeNestedTool: staticExecutor(
          writeOutput({ file: '/ws/a.ts', before, after, backupId: 'backup-1' }),
        ),
      }),
    );
    const output = readOutput(result);

    // 用路由层那份采集函数断言：非空 = `session_file_diffs` 会多一行。
    const collected = collectFileDiffsFromToolOutput(output);
    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({ file: '/ws/a.ts', before, after, status: 'modified' });
    // 备份引用必须一起带出来：单文件撤回靠它找回改动前的正文。
    expect(collected[0]?.backupBeforeRef?.backupId).toBe('backup-1');
    expect(output.fileDiffsTruncated).toBeUndefined();
  });

  it('bash 的前后快照 diff 走同一条采集路径', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.bash({ command: 'echo hi > b.txt' }); return 1;",
        executeNestedTool: staticExecutor({
          command: 'echo hi > b.txt',
          exitCode: 0,
          kind: 'exit',
          output: '',
          diffs: [
            {
              file: '/ws/b.txt',
              before: '',
              after: 'hi' + String.fromCharCode(10),
              additions: 1,
              deletions: 0,
              status: 'added',
            },
          ],
        }),
      }),
    );

    const collected = collectFileDiffsFromToolOutput(readOutput(result));
    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({ file: '/ws/b.txt', status: 'added' });
  });

  it('before === after 的空改动不记录（bash 快照会给这种形态）', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.read({ path: 'c.ts' }); return 1;",
        executeNestedTool: staticExecutor({
          diffs: [{ file: '/ws/c.ts', before: 'same', after: 'same', additions: 0, deletions: 0 }],
        }),
      }),
    );
    const output = readOutput(result);

    expect(output.diffs).toBeUndefined();
    expect(collectFileDiffsFromToolOutput(output)).toHaveLength(0);
  });

  it('before / after 先按出口预算裁剪，不让 output 背传不出去的全量正文', async () => {
    const long = 'x'.repeat(SLIM_DIFF_TEXT_MAX_CHARS + 500);

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.write({ path: 'big.ts', content: 'y' }); return 1;",
        executeNestedTool: staticExecutor(
          writeOutput({ file: '/ws/big.ts', before: long, after: 'y' }),
        ),
      }),
    );
    const carried = readOutput(result).diffs?.[0]?.before ?? '';

    expect(carried.length).toBeLessThan(long.length);
    // 与出口同一个预算与同一个标记：库里存的、客户端能拿到的必须同一口径。
    expect(carried.startsWith('x'.repeat(SLIM_DIFF_TEXT_MAX_CHARS))).toBe(true);
    expect(carried).toContain('[truncated,');
  });

  it('超过文件数上限的部分计入 fileDiffsTruncated（不静默丢弃）', async () => {
    let index = 0;
    const executeNestedTool = vi.fn(
      async ({ request }: { request: { toolCallId: string; toolName: string } }) => {
        index += 1;
        return {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: writeOutput({ file: '/ws/f' + index + '.ts', before: 'a', after: 'b' }),
          isError: false,
          durationMs: 1,
        };
      },
    );
    const body = Array.from(
      { length: CODE_RUN_FILE_DIFF_MAX_FILES + 2 },
      () => "await tools.write({ path: 'x', content: 'y' });",
    ).join(String.fromCharCode(10));

    const result = await handleCodeRunTool(
      makeCtx({ code: body + String.fromCharCode(10) + 'return 1;', executeNestedTool }),
    );
    const output = readOutput(result);

    expect(output.diffs).toHaveLength(CODE_RUN_FILE_DIFF_MAX_FILES);
    // 封顶必须显式回报：否则「只记了 30 个」与「只改了 30 个」不可区分。
    expect(output.fileDiffsTruncated).toBe(2);
  });

  it('重放命中的子调用不重复采集（增删行数不得累加两遍）', async () => {
    const priorParameters = { path: 'a.ts', content: 'x' };
    const executionContext: SandboxExecutionContext = {
      resumeSideEffectCalls: [
        {
          ordinal: 0,
          tool: 'write',
          identity: buildSubCallIdentity('write', priorParameters),
          output: 'done',
          isError: false,
        },
      ],
      resumeCompletedSubCalls: [
        {
          identity: buildSubCallIdentity('write', priorParameters),
          output: { preview: 'done', isError: false },
          isError: false,
        },
      ],
    };
    const executed: string[] = [];

    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.write({ path: 'a.ts', content: 'x' }); return 1;",
        executeNestedTool: makeEchoExecutor(executed),
        executionContext,
      }),
    );
    const output = readOutput(result);

    // 副作用没有真的再执行 —— 那么它的 diff 也不能被再记一次。
    expect(executed).toEqual([]);
    expect(output.calls[0]).toMatchObject({ resumed: true });
    expect(output.diffs).toBeUndefined();
    expect(collectFileDiffsFromToolOutput(output)).toHaveLength(0);
  });

  it('采集结果能走完 route 层三步：traceFileDiffs → mergeFileDiffs → 变更卡片', async () => {
    const result = await handleCodeRunTool(
      makeCtx({
        code: "await tools.write({ path: 'a.ts', content: 'y' }); return 1;",
        executeNestedTool: staticExecutor(
          writeOutput({ file: '/ws/a.ts', before: 'x', after: 'y', backupId: 'b-1' }),
        ),
      }),
    );

    // 与 `routes/stream.ts` 的收尾顺序一一对应：采集 → 按出口预算归一 → 并进回合累计表
    // （`buildModifiedFilesSummaryContent` 就是「本轮修改了 N 个文件」那张卡片的数据）。
    const traced = traceFileDiffs({
      clientRequestId: 'req-1',
      diffs: collectFileDiffsFromToolOutput(readOutput(result)),
      requestId: 'req-1:tool:call-code',
      toolCallId: 'call-code',
      toolName: 'run_code',
    });
    const merged = new Map<string, FileDiffContent>();
    mergeFileDiffs(merged, traced);
    const summary = buildModifiedFilesSummaryContent(merged);

    expect(traced).toHaveLength(1);
    // 归属必须是 run_code：审查面板与卡片靠它区分「这笔改动是谁做的」。
    expect(traced[0]?.toolName).toBe('run_code');
    expect(summary?.title).toContain('1 个文件');
    expect(summary?.files[0]?.file).toBe('/ws/a.ts');
  });
});
