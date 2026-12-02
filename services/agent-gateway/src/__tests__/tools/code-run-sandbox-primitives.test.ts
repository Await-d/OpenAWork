import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SandboxHandlerContext } from '../../tools/sandbox/context.js';
import { handleCodeRunTool } from '../../tools/sandbox/handlers/code.js';

/**
 * `run_code` 沙箱原语的三条契约（缺陷 A1 / A3 / A4）。
 *
 * 这一组用例全部走**真实**的 `node-vm` 基底（不注入假基底）：它们验证的正是
 * 「vm 里到底有没有这个东西」「栈长什么样」，换成替身就什么都没测到。
 *
 * 1. **宿主计时器**：vm 是独立 realm，宿主全局一个都不在。而
 *    `await new Promise((r) => setTimeout(r, 1000))`（等后台 bash 任务）是完全正当的
 *    用法，缺了就是硬失败。注入之后还有一条同样重要的不变量：**执行结束后必须清干净**，
 *    否则一个 `setInterval` 就把网关的事件循环永久钉住。
 * 2. **语法错误的行号**：解析期错误的栈里没有 `at run_code.js:L:C` 帧，位置只在首行
 *    的裸标注上。丢掉它，模型就只剩一句 `Unexpected identifier`，得整段重读自己刚写的
 *    几十行代码。
 * 3. **动态 import**：不接 `importModuleDynamically` 时是
 *    `A dynamic import callback was not specified.`——纯 Node 内部术语，零可操作信息。
 */

interface CodeRunOutput {
  ok: boolean;
  result: unknown;
  logs: string[];
  failure?: { kind: string; message: string };
}

function readOutput(result: { output: unknown } | null): CodeRunOutput {
  return result?.output as CodeRunOutput;
}

/** 本次用例都不该发生子调用：真发生了就让它响亮地失败，而不是静默通过。 */
const unexpectedSubCall: SandboxHandlerContext['executeNestedTool'] = async () => {
  throw new Error('本用例不应发生子调用');
};

function makeCtx(code: string, timeoutMs?: number): SandboxHandlerContext {
  const rawInput: Record<string, unknown> = { code };
  if (timeoutMs !== undefined) rawInput.timeoutMs = timeoutMs;
  return {
    request: { toolCallId: 'call-code', toolName: 'run_code', rawInput },
    sessionId: 'session-1',
    rawInput,
    signal: new AbortController().signal,
    observability: undefined,
    executionContext: undefined,
    sshResolution: null,
    executeGatewayManagedTool: async () => null,
    executeNestedTool: unexpectedSubCall,
  };
}

/** 取失败描述（`result.error` 与 `failure.message` 同源，取后者更直白）。 */
function readFailure(output: CodeRunOutput): string {
  return output.failure?.message ?? '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('run_code 沙箱原语：宿主计时器', () => {
  it('setTimeout 可用，且 await 它会真的等', async () => {
    const startedAt = Date.now();
    const result = await handleCodeRunTool(
      makeCtx(
        [
          'const t0 = Date.now();',
          'await new Promise((resolve) => setTimeout(resolve, 30));',
          'return Date.now() - t0;',
        ].join('\n'),
      ),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    expect(typeof output.result).toBe('number');
    // 真的等了：`setTimeout` 若只是个立刻 resolve 的空壳，这里会是 0。
    expect(Number(output.result)).toBeGreaterThanOrEqual(20);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(20);
  });

  it('clearTimeout / setInterval / clearInterval / queueMicrotask 都在，setImmediate 与宿主同真同假', async () => {
    const result = await handleCodeRunTool(
      makeCtx(
        [
          'const names = [',
          '  typeof setTimeout,',
          '  typeof clearTimeout,',
          '  typeof setInterval,',
          '  typeof clearInterval,',
          '  typeof queueMicrotask,',
          '];',
          'return { names, immediate: typeof setImmediate, clearImmediate: typeof clearImmediate };',
        ].join('\n'),
      ),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    const shaped = output.result as {
      names: string[];
      immediate: string;
      clearImmediate: string;
    };
    expect(shaped.names).toEqual(['function', 'function', 'function', 'function', 'function']);
    // 不硬编码「有」或「没有」：注入侧是按 `typeof` 探测的，这里必须同口径。
    const hostHasImmediate = typeof setImmediate === 'function';
    expect(shaped.immediate).toBe(hostHasImmediate ? 'function' : 'undefined');
    expect(shaped.clearImmediate).toBe(
      typeof clearImmediate === 'function' ? 'function' : 'undefined',
    );
  });

  it('queueMicrotask 的回调在本次执行内真的跑了', async () => {
    const result = await handleCodeRunTool(
      makeCtx(
        [
          'let ran = false;',
          'queueMicrotask(() => {',
          '  ran = true;',
          '});',
          'await Promise.resolve();',
          'return ran;',
        ].join('\n'),
      ),
    );

    expect(readOutput(result).ok).toBe(true);
    expect(readOutput(result).result).toBe(true);
  });

  it('执行结束后残留的 setInterval / setTimeout 不再触发（不留句柄）', async () => {
    const result = await handleCodeRunTool(
      makeCtx(
        [
          "setInterval(() => { console.log('tick'); }, 5);",
          "setTimeout(() => { console.log('late'); }, 5);",
          "return 'ok';",
        ].join('\n'),
      ),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(true);
    // `logs` 是 handler 内部那个数组的**引用**，所以「之后还往里写过东西」是可观测的：
    // 这正是「有没有留下活着的计时器」的判据（比数句柄可靠，也不依赖实现细节）。
    const baseline = output.logs.length;
    await sleep(80);

    expect(output.logs.length).toBe(baseline);
    expect(output.logs.some((line) => line.includes('late'))).toBe(false);
    expect(output.logs.some((line) => line.includes('tick'))).toBe(false);
  });

  it('计时器回调抛错转成日志，不会冒成宿主的 uncaughtException', async () => {
    const result = await handleCodeRunTool(
      makeCtx(
        [
          'await new Promise((resolve) => {',
          '  setTimeout(() => {',
          '    resolve();',
          '    null.boom;',
          '  }, 5);',
          '});',
          "return 'ok';",
        ].join('\n'),
      ),
    );
    const output = readOutput(result);

    // 程序本身是成功的：异常发生在回调里，没有 await 链可以传。
    expect(output.ok).toBe(true);
    // 但模型必须看得到它，否则只会以为「定时器没生效」然后无限重试同一写法。
    expect(output.logs.some((line) => line.startsWith('[error] 计时器回调抛错'))).toBe(true);
  });
});

describe('run_code 报错定位：语法错误也要给行号', () => {
  it('SyntaxError 带上「第 N 行」（栈里只有裸位置行，没有 at 帧）', async () => {
    const result = await handleCodeRunTool(
      makeCtx(['const config = {', '  a: 1', '  b: 2', '};', 'return config;'].join('\n')),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    expect(output.failure?.kind).toBe('exception');
    // 少一个逗号：报错落在第 3 行（`b: 2`）。
    expect(readFailure(output)).toContain('第 3 行');
    expect(readFailure(output)).toContain('位置（按你提交的 code 计行）');
  });

  it('运行期错误的定位格式不变（仍带列号）', async () => {
    const result = await handleCodeRunTool(
      makeCtx(['const value = null;', 'return value.missing;'].join('\n')),
    );
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    // 既有能力不能被「顺手统一格式」改掉：`at <anonymous> (run_code.js:3:12)` 这条
    // 路径本来就是对的，列号必须保留。
    expect(readFailure(output)).toMatch(/第 2 行第 \d+ 列/);
  });

  it('包装尾上的行号不报给模型（指向它提交代码之外的行会把人带偏）', async () => {
    const result = await handleCodeRunTool(makeCtx('const broken = {'));
    const output = readOutput(result);

    expect(output.ok).toBe(false);
    // 语法上缺 `}`，报错行落在包装尾 `})()` 上：换算后已超出 code 行数，必须丢弃。
    expect(readFailure(output)).not.toContain('第 2 行');
  });
});

/**
 * 当前运行时是否**真的**支持 `importModuleDynamically`。
 *
 * 实测差异是硬事实：**Bun 支持**（生产网关跑在 Bun 上，`import('node:fs')` 直接可用）；
 * **Node 22 需要 `--experimental-vm-modules`**，vitest 默认不带，于是同一个选项只会换来
 * `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG`。
 *
 * 两种运行时都必须「说人话」，所以这里按实际能力分支断言，而不是假设只有一种——
 * 也不把「本机能跑」当成「生产能跑」（Bun 侧另有下面的子进程用例覆盖）。
 */
async function probeDynamicImportSupport(): Promise<boolean> {
  const result = await handleCodeRunTool(
    makeCtx(["const fs = await import('node:fs');", 'return typeof fs.readFileSync;'].join('\n')),
  );
  const output = readOutput(result);
  return output.ok && output.result === 'function';
}

let dynamicImportSupport: Promise<boolean> | undefined;

/** 探测只做一次：结果只取决于运行时，与用例顺序无关。 */
function dynamicImportSupported(): Promise<boolean> {
  dynamicImportSupport ??= probeDynamicImportSupport();
  return dynamicImportSupport;
}

/** 运行时是不是 Bun（生产网关就是）。 */
function detectBun(): boolean {
  try {
    execFileSync('bun', ['--version'], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

const bunAvailable = detectBun();

/**
 * 生产运行时（Bun）里同一段代码的行为。
 *
 * 为什么必须单独跑一次：`test:unit` 跑在 Node 上，而网关跑在 Bun 上。如果只在 Node 里
 * 断言「给出可操作指引」，就永远不知道 `import('node:fs')` 到底能不能用——而「能不能」
 * 正是选择「接 `importModuleDynamically`」而不是「只改写错误文案」的唯一依据。
 */
const BUN_PROBE_MARKER = '__RUN_CODE_PROBE__';

function runBunDynamicImportProbe(): { imported: unknown; blocked: unknown } {
  const providerPath = fileURLToPath(
    new URL('../../tools/sandbox/code-runtime/node-vm-provider.ts', import.meta.url),
  );
  const script = [
    `import { nodeVmCodeRuntimeProvider } from ${JSON.stringify(providerPath)};`,
    'const run = (code) =>',
    '  nodeVmCodeRuntimeProvider.run({ code, timeoutMs: 5000, globals: {}, onTimeout: () => {} });',
    `const imported = await run(${JSON.stringify("const fs = await import('node:fs');\nreturn typeof fs.readFileSync;")});`,
    `const blocked = await run(${JSON.stringify("return await import('./local.js');")});`,
    `console.log(${JSON.stringify(BUN_PROBE_MARKER)} + JSON.stringify({ imported, blocked }));`,
  ].join('\n');

  const stdout = execFileSync('bun', ['-e', script], { encoding: 'utf8', timeout: 60_000 });
  const line = stdout
    .split('\n')
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(BUN_PROBE_MARKER))
    .pop();
  if (line === undefined) {
    throw new Error(`bun 探针没有输出结果标记，实际输出：${stdout}`);
  }
  return JSON.parse(line.slice(BUN_PROBE_MARKER.length)) as { imported: unknown; blocked: unknown };
}

describe('run_code 动态 import', () => {
  it('node 内置模块可 import，或在运行时确实不支持时给出可操作指引', async () => {
    const result = await handleCodeRunTool(
      makeCtx(["const fs = await import('node:fs');", 'return typeof fs.readFileSync;'].join('\n')),
    );
    const output = readOutput(result);
    const supported = await dynamicImportSupported();

    if (supported) {
      expect(output.ok).toBe(true);
      expect(output.result).toBe('function');
      return;
    }

    // 不支持的运行时也必须给出可操作指引，绝不能把 Node 内部术语摊给模型。
    expect(output.ok).toBe(false);
    const failure = readFailure(output);
    expect(failure).toContain('tools.read');
    expect(failure).not.toContain('ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING');
    expect(failure).not.toContain('A dynamic import callback was not specified');
  });

  it('按路径 import 给出可操作指引，而不是宿主的 Cannot find module', async () => {
    const result = await handleCodeRunTool(makeCtx("return await import('./local.js');"));
    const output = readOutput(result);
    const failure = readFailure(output);

    expect(output.ok).toBe(false);
    // 指引必须落到模型真能用的替代品上，而不是只说「不支持」。
    expect(failure).toContain('tools.read');
    // 关键回归：宿主解析器会把本机源码路径写进错误里，那句对模型毫无意义。
    expect(failure).not.toContain('imported from');
    expect(failure).not.toContain('node-vm-provider');
    if (await dynamicImportSupported()) {
      // 回调真的被调用了：这时才有「按路径 import」这条专属文案。
      expect(failure).toContain('沙箱不支持按路径 import');
    }
  });

  it.skipIf(!bunAvailable)('生产运行时（bun）：import 可用，按路径 import 被拦下', () => {
    const probe = runBunDynamicImportProbe();
    const imported = probe.imported as { value?: unknown; error?: unknown };
    const blocked = probe.blocked as { error?: unknown };

    expect(imported.error).toBeUndefined();
    expect(imported.value).toBe('function');
    expect(String(blocked.error)).toContain('沙箱不支持按路径 import');
  });
});
