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
 * 给程序的 Promise 套上剩余预算。
 *
 * 为什么需要它：`runInContext` 的 `timeout` 只在**同步执行**期间生效，一旦程序
 * `await` 出去（等子工具），vm 的计时器就不再管它了。没有这一层，一个
 * `await new Promise(() => {})` 会让回合永远不返回。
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
        reject(error instanceof Error ? error : new Error(String(error)));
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
        error: error instanceof Error ? error.message : String(error),
        failure: timedOut || isSyncTimeout ? 'timeout' : 'exception',
      };
    }
  },
};
