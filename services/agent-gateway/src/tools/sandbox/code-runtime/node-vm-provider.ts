/**
 * 默认执行基底：进程内 `node:vm`。
 *
 * 这段逻辑从 `handlers/code.ts` **原样搬过来**，一行为变：同样的 `createContext` /
 * `runInContext` 选项、同样的「先量同步前缀耗时、再把剩余预算套到异步部分」、
 * 同样的超时文案。搬动而不是重写，是为了让那 16 条 handler 用例仍然构成有效回归。
 *
 * 两个必须理解的点：
 * 1. **不是安全边界**（`isSecurityBoundary: false`）。Bun 不认
 *    `codeGeneration: { strings: false }`，实测 `this.constructor.constructor('return process')()`
 *    仍能拿到宿主对象。所以这个基底只负责「跑起来」，隔离靠人工审批，不靠它。
 * 2. `timeout` 只覆盖**同步**前缀（`while (true) {}` 这类只能靠它中断）；异步部分由
 *    这里的 `withTimeout` 兜——两者缺一，对应那类死循环就挂住整个网关。
 */

import { createContext, runInContext } from 'node:vm';
import type { CodeRuntimeProvider, CodeRuntimeRunInput, CodeRuntimeRunResult } from './types.js';

/**
 * 用户代码在 vm 里的文件名（`runInContext` 的 `filename` 选项）。
 *
 * 实测 Bun 的栈帧形如 `at <anonymous> (run_code.js:3:19)`，这是唯一能定位到
 * 模型提交代码上的信息。宿主帧（`at runInContext (unknown)`、`at /path/[eval]:1:71`）
 * 不含这个文件名，因此按它过滤即可，不需要额外的宿主特征表。
 */
const USER_FRAME_PATTERN = /run_code\.js:(\d+):(\d+)/;

/**
 * 「位置行」：JSC 给**解析期**错误打的首行形态。
 *
 * 实测 `runInContext` 抛 SyntaxError 时栈长这样：
 *
 * ```
 * run_code.js:3
 *   c: 2
 *   ^
 *
 * SyntaxError: Unexpected identifier 'c'. …
 *     at <parse> (run_code.js:3)
 * ```
 *
 * 首行是裸的 `run_code.js:3`——没有 `at ` 前缀，**也没有列号**；紧随其后的
 * `at <parse> (run_code.js:3)` 同样没有列号，所以 `USER_FRAME_PATTERN` 一个都
 * 匹配不上，位置被整段丢掉，模型只看到一句 `Unexpected identifier 'c'. …`。
 * 语法错误恰恰是「最需要行号」的一类（模型得回去改自己刚写的那几行）。
 */
const USER_LOCATION_LINE_PATTERN = /^run_code\.js:(\d+)(?::(\d+))?$/;

/**
 * 沙箱内的 `import()` 落到哪里。
 *
 * 这个 vm 基底**不是安全边界**（见文件头第 1 点），因此这里不做路径白名单：
 * 真正的约束在上游审批。但相对 / 绝对路径**必须明确拒绝**，而不是交给宿主去解析——
 * 宿主 `import()` 的基准是本文件所在目录，`import('./foo.js')` 会得到
 * `Cannot find module './foo.js' imported from /…/code-runtime/node-vm-provider.ts`，
 * 那句宿主路径对模型毫无意义，还会让人以为工作区里真有一个可用的模块解析器。
 */
const RELATIVE_SPECIFIER_PATTERN = /^(?:\.{1,2}\/|\/|[A-Za-z]:[\\/]|file:)/;

/**
 * 包装头占用的行数。
 *
 * 代码是 `(async () => {\n${code}\n})()` 包起来的，所以栈里的第 1 行是包装头，
 * 模型提交的第 1 行实际落在文件第 2 行。报错时换算回去，模型才能直接定位。
 */
const WRAPPER_LINE_OFFSET = 1;

/** 只带最靠前的几帧：更深的帧是同一个错误在调用链上的重复，没有额外信息。 */
const MAX_USER_STACK_FRAMES = 3;

/**
 * 「当前运行时压根没给动态 import 支持」的三种形态。
 *
 * - `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`：调用方没传回调；
 * - `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG`：传了回调，但运行时要求
 *   `--experimental-vm-modules`——**实测 Node 22 默认就是这一档，Bun 不需要该 flag**；
 * - `A dynamic import callback was not specified.`：同一件事的文案形态。
 *
 * 三者对模型都是零信息量的内部术语（模型能做的只有「换个写法再试一次」），
 * 所以统一翻译成可操作指引。这不是可选的润色：同一份代码在 Bun / Node 两种运行时下
 * 的失败形态必须一致地「说人话」，否则排障时会被误导成「沙箱坏了」。
 */
const DYNAMIC_IMPORT_UNAVAILABLE_PATTERN =
  /ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING(?:_FLAG)?|A dynamic import callback was not specified/;

/** 动态 import 不可用时的替代方案。必须指向真实存在的能力，而不是只说「不支持」。 */
const DYNAMIC_IMPORT_UNAVAILABLE_HINT =
  '当前运行时不允许在沙箱里动态 import（import()）。' +
  '取数据请改用子调用：tools.read / tools.glob / tools.grep 读文件与搜索，tools.bash 执行命令。';

/**
 * 沙箱里**不存在**的宿主全局名。
 *
 * 与 `handlers/code.ts` 的 `globals`（只有 `tools` / `console` / 计时器）对应。
 * 列成名单而不是「任意未定义变量」：模型把变量名拼错（`foo is not defined`）时，
 * 给「沙箱没有 process」的提示会把它引向完全错误的方向。
 */
const HOST_GLOBAL_UNAVAILABLE_NAMES =
  'process|require|module|exports|__dirname|__filename|Buffer|fetch|URL|TextEncoder|TextDecoder|atob|btoa|global';

/**
 * 引用宿主全局时抛出的 `ReferenceError` 形态。
 *
 * 两种运行时的文案不同：V8（Node）是 `ReferenceError: process is not defined`，
 * JSC（Bun）是 `ReferenceError: Can't find variable: process`。
 */
const HOST_GLOBAL_UNAVAILABLE_PATTERN = new RegExp(
  `\\bReferenceError:\\s*(?:(?:${HOST_GLOBAL_UNAVAILABLE_NAMES}) is not defined|Can't find variable:\\s*(?:${HOST_GLOBAL_UNAVAILABLE_NAMES}))\\b`,
);

/**
 * 宿主全局不可用时的替代方案。
 *
 * 追加在原始错误之后（**不替换**）：原始文案里的变量名（`process` / `fetch`）是
 * 模型判断自己写错了什么的依据，丢掉它只会让错误更模糊。
 */
const HOST_GLOBAL_UNAVAILABLE_HINT =
  '沙箱里没有 Node / Web 的宿主全局（process / require / fetch / Buffer / URL / TextEncoder 等）。' +
  '需要工作目录、环境变量或系统信息时改用子调用：tools.bash({ command: "pwd" }) 之类。';

/**
 * 读取异常的 `stack`，**不依赖 `instanceof Error`**。
 *
 * vm 的 context 是独立 realm，其 `Error` 构造函数与宿主不是同一个，跨 realm 的
 * `instanceof Error` 为 **false**。第一版实现用 `error instanceof Error` 做前置
 * 判断，于是在**最有价值的那条路径上**（用户代码抛错）直接跳过了栈解析，退化成
 * 只回一句 message（2026-12-01 排障：现场输出里带 `TypeError: ` 前缀，正是走了
 * `String()` 分支的证据——`error.message` 不会有类型前缀）。
 *
 * 因此这里只做鸭子类型判定：有 `stack` 字符串就用。
 */
function readErrorStack(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const stack = (error as { stack?: unknown }).stack;
  return typeof stack === 'string' && stack.length > 0 ? stack : undefined;
}

/**
 * 把异常文本翻译成模型能直接行动的形式。
 *
 * 两类已知的「环境能力缺失」都换成可操作指引：动态 import（运行时限制）与
 * 宿主全局（沙箱只有 tools / console / 计时器）。两者都是模型无法从原始文案
 * 反推「该怎么办」的形态，而 `run_code` 一次失败就是整段脚本重跑。
 */
function resolveExceptionMessage(raw: string): string {
  if (DYNAMIC_IMPORT_UNAVAILABLE_PATTERN.test(raw)) return DYNAMIC_IMPORT_UNAVAILABLE_HINT;
  // 追加而不是替换：变量名本身是模型定位写错位置的线索。
  if (HOST_GLOBAL_UNAVAILABLE_PATTERN.test(raw)) return `${raw}\n${HOST_GLOBAL_UNAVAILABLE_HINT}`;
  return raw;
}

/**
 * 把异常渲染成「message + 用户代码位置」。
 *
 * 为什么必须带位置：Bun/JSC 的 `error.message` 只有一句描述（现场是
 * `TypeError: undefined is not an object (evaluating 'JSON.stringify(v).length')`），
 * 既没有行号也没有堆栈。模型拿到它只能整段重读自己写的代码去猜，而 `run_code`
 * 通常是一段几十行的编排脚本，猜错的代价是整段重跑。
 *
 * 只翻译落在用户代码上的帧，并把行号换算回「模型提交的第几行」；一个都匹配不到
 * （超时、宿主自身故障）时退回纯 message，与改动前完全一致。
 *
 * message 一律用 `String(error)`：它跨 realm 安全，且保留 `TypeError:` 这类类型
 * 前缀——那对模型区分「引用错变量」与「调用方式不对」是有用的线索。
 *
 * `codeLineCount` 用来丢掉包装尾那一帧：`})()` 也会出现在栈里，换算后会指向
 * 提交代码之外的行号，模型会去找一个不存在的「第 N 行」。
 */
function buildExceptionDetail(error: unknown, codeLineCount: number): string {
  const raw = String(error);
  const message = resolveExceptionMessage(raw);
  const stack = readErrorStack(error);
  if (stack === undefined) return message;

  const stackLines = stack.split('\n');
  const locations: string[] = [];
  for (const rawLine of stackLines) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) continue;
    const matched = USER_FRAME_PATTERN.exec(line);
    if (!matched) continue;
    const rawLineNo = matched[1];
    const rawColumnNo = matched[2];
    if (rawLineNo === undefined || rawColumnNo === undefined) continue;
    const userLine = Math.max(Number(rawLineNo) - WRAPPER_LINE_OFFSET, 1);
    if (userLine > codeLineCount) continue;
    locations.push(`第 ${userLine} 行第 ${rawColumnNo} 列`);
    if (locations.length >= MAX_USER_STACK_FRAMES) break;
  }

  // 兜底：解析期错误（SyntaxError）只有裸位置行，见 `USER_LOCATION_LINE_PATTERN`。
  // **只在第一轮一个都没匹配到时**才走——已经能定位的报错，文案一个字都不改。
  // 这类位置通常没有列号，所以退化成「第 N 行」，不编造列。
  if (locations.length === 0) {
    for (const rawLine of stackLines) {
      const matched = USER_LOCATION_LINE_PATTERN.exec(rawLine.trim());
      if (!matched) continue;
      const rawLineNo = matched[1];
      if (rawLineNo === undefined) continue;
      const userLine = Math.max(Number(rawLineNo) - WRAPPER_LINE_OFFSET, 1);
      // 与栈帧同口径：落在包装尾（`})()`）上的行号不是模型写的，不能报出去。
      if (userLine > codeLineCount) continue;
      const rawColumnNo = matched[2];
      locations.push(
        rawColumnNo === undefined ? `第 ${userLine} 行` : `第 ${userLine} 行第 ${rawColumnNo} 列`,
      );
      break;
    }
  }

  if (locations.length === 0) return message;
  return `${message}\n位置（按你提交的 code 计行）：${locations.join('；')}`;
}

/**
 * 给程序的 Promise 套上剩余预算。
 *
 * 为什么需要它：`runInContext` 的 `timeout` 只在**同步执行**期间生效，一旦程序
 * `await` 出去（等子工具），vm 的计时器就不再管它了。没有这一层，一个
 * `await new Promise(() => {})` 会让回合永远不返回。
 *
 * **reject 必须原样透传**：vm 里的错误来自独立 realm，`error instanceof Error`
 * 为 false，包装成 `new Error(String(error))` 会把原始 `stack`（含
 * `run_code.js:LINE:COL` 的定位帧）整段丢掉，只剩一句 `Error: TypeError: …`。
 * 那正是「run_code 报错看不出哪一行」的成因之一，别再改回去。
 */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`run_code 执行超过 ${ms}ms 预算，已中止`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        // 「reject 必须原样透传」（见上方）：错误来自 vm 的独立 realm，不是宿主 `Error`
        // 实例，包装成 `new Error(...)` 会丢掉 `run_code.js:LINE:COL` 的定位帧。
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(error);
      },
    );
  });
}

export const nodeVmCodeRuntimeProvider: CodeRuntimeProvider = {
  id: 'node-vm',
  isSecurityBoundary: false,

  async run(input: CodeRuntimeRunInput): Promise<CodeRuntimeRunResult> {
    const startedAt = Date.now();
    /** 异步预算是否已触发（同步前缀的超时走 error.code，见 catch）。 */
    let timedOut = false;
    try {
      // 独立 realm：`process` / `require` / 宿主全局都不在这个上下文里。
      // 注意这只是「不主动注入」，不是隔离——见文件头第 1 点。
      const context = createContext(input.globals, { name: 'run_code' });
      // 包成 async IIFE：既允许代码里直接 `await`，又让 `return` 成为结论出口。
      const returned = runInContext(`(async () => {\n${input.code}\n})()`, context, {
        filename: 'run_code.js',
        timeout: input.timeoutMs,
        // `await import('node:fs')` 的支持点。不传它，Bun/Node 都会抛
        // `TypeError [ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING]: A dynamic import
        // callback was not specified.` —— 一句纯 Node 内部术语，模型拿到它只会
        // 反复重试同一个写法。实测（bun 1.x）该选项在 Bun 里**生效**：回调收到
        // `(specifier, referrer, importAttributes, …)`，返回宿主的 `import()` 结果
        // 即可，`import('node:fs')` 与裸包名都能解析。
        //
        // 相对 / 绝对路径明确拒绝（见 `RELATIVE_SPECIFIER_PATTERN`）：宿主解析基准
        // 是本文件所在目录，放过去只会得到一句指向宿主源码路径的
        // `Cannot find module`。
        importModuleDynamically: (specifier: string) => {
          if (RELATIVE_SPECIFIER_PATTERN.test(specifier)) {
            throw new Error(
              `沙箱不支持按路径 import（收到「${specifier}」）：代码跑在独立 realm 里，` +
                '没有工作区文件系统上下文。读文件请用 tools.read / tools.glob / tools.grep，' +
                '执行命令请用 tools.bash；只有 `node:fs` 这类内置模块或已安装的包可以 import。',
            );
          }
          return import(specifier);
        },
      }) as unknown;
      const elapsed = Date.now() - startedAt;
      const remaining = Math.max(input.timeoutMs - elapsed, 1);
      const value = await withTimeout(Promise.resolve(returned), remaining, () => {
        timedOut = true;
        input.onTimeout();
      });
      return { value };
    } catch (error) {
      // 同步死循环由 vm 的 `timeout` 选项中断，抛的是带 code 的 Error；
      // 用 code 判定而不是匹配文案，文案改了也不会静默误分类。
      const isSyncTimeout =
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
      return {
        error: buildExceptionDetail(error, input.code.split('\n').length),
        failure: timedOut || isSyncTimeout ? 'timeout' : 'exception',
      };
    }
  },
};
