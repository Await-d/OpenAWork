/**
 * `run_code` 域 handler（PTC / Programmatic Tool Calling）。
 *
 * 与 `batch` 的关系：两者都是「一次工具调用 → N 个子调用」，但执行模型不同。
 * - `batch`：**并发**跑一组**预先声明**的调用，全部子结果都回到模型上下文。
 * - `run_code`：**顺序**跑一段**模型生成**的代码，代码自己消费子结果，
 *   只把 `return` 的结论回到上下文。省的是往返次数与上下文体积。
 *
 * 因此这里复用 `batch` 已经打磨过的三件套，而不是另起一套：
 *   1. 子调用统一经 `ctx.executeNestedTool`（完整权限阶梯 + 实时输出通道）；
 *   2. 审批挂起用 `pendingPermissionRequestId` 冒泡，不落成 `error`；
 *   3. 续跑用 `buildSubCallIdentity` + `ResumedSubCallPool`，避免副作用做两遍。
 *
 * 关于隔离：代码跑在 `node:vm` 的独立 realm 里，只注入 `tools` 与 `console`。
 * **这不是安全边界** —— Bun 不认 `codeGeneration: { strings: false }`，实测
 * `this.constructor.constructor('return process')()` 仍能拿到宿主对象。所以
 * `run_code` 的定位与 `bash` 同级：默认需要用户批准（未注册权限分类 →
 * `resolvePermissionCategory` fail-closed 到 `custom` → 默认 ask）。
 */

import type { ToolCallRequest, ToolCallResult } from '@openAwork/agent-core';
import type { BatchSubToolProgress } from '@openAwork/shared';
import { createContext, runInContext } from 'node:vm';
import { logGatewayWarn } from '../../../infra/gateway-logger.js';
import {
  CODE_RUN_CALL_PREVIEW_CHARS,
  CODE_RUN_DISALLOWED,
  CODE_RUN_LOG_LINE_MAX_CHARS,
  CODE_RUN_LOG_MAX_ENTRIES,
  CODE_RUN_MAX_CODE_CHARS,
  CODE_RUN_MAX_TOOL_CALLS,
  CODE_RUN_RESULT_MAX_CHARS,
  CODE_RUN_TIMEOUT_DEFAULT_MS,
  CODE_RUN_TIMEOUT_MAX_MS,
  isCodeRunDisabled,
} from '../../code-tools.js';
import type { SandboxHandlerContext } from '../context.js';
import { buildSubCallIdentity, ResumedSubCallPool } from '../sub-call-identity.js';

type CodeRunStatus = 'completed' | 'error' | 'skipped' | 'pending';

interface CodeRunCallRecord {
  tool: string;
  identity: string;
  status: CodeRunStatus;
  isError: boolean;
  preview: string;
  durationMs?: number;
  resumed?: boolean;
}

/**
 * 把任意值转成可读字符串。
 *
 * 不用 `String(value)` 兜底：对普通对象它会得到 `[object Object]`，把「工具返回了
 * 一个结构化结果」变成一句无信息量的废话（`no-base-to-string` 拦的正是这个）。
 * 按类型分派后，字符串/数字/布尔保持原样，其余一律 JSON 化。
 */
function stringifyUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[无法序列化的输出]';
  }
}

/** 把任意值压成一行预览；超过 `CODE_RUN_CALL_PREVIEW_CHARS` 截断并标注。 */
function buildPreview(output: unknown): string {
  const text = stringifyUnknown(output);
  if (text.length <= CODE_RUN_CALL_PREVIEW_CHARS) return text;
  return `${text.slice(0, CODE_RUN_CALL_PREVIEW_CHARS)}…（预览已截断，共 ${text.length} 字符）`;
}

/**
 * 结论裁剪。
 *
 * 只对**序列化后**超长的值降级成「头部字符串 + 标记」，不改变短值的原始类型 ——
 * 前端与模型都依赖 `result` 的实际类型（对象/数组/数字），统一转成字符串会
 * 让「返回了 3 条」变成「返回了 "3"」。
 */
function clipResult(value: unknown): unknown {
  if (value === undefined) return null;
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? 'null';
  } catch {
    return '[返回值无法序列化为 JSON]';
  }
  if (serialized.length <= CODE_RUN_RESULT_MAX_CHARS) return value;
  return `${serialized.slice(0, CODE_RUN_RESULT_MAX_CHARS)}…（结论已截断，共 ${serialized.length} 字符）`;
}

/** 日志参数格式化：`Error` 取名称+消息，其余走统一序列化。 */
function formatLogArg(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return stringifyUnknown(value);
}

/** `tools.call(name, params)` 的入参归一：非对象一律当空参数，而不是报错。 */
function toParameters(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/**
 * 续跑条目的输出归一。
 *
 * 两种来源：`batch` 留的是**完整 output**（任意值）；`run_code` 自己在
 * `calls[].preview` 里只留了头部，`readResumeCompletedSubCalls` 会把它包成
 * `{ preview, isError }`。直接对后者再 `buildPreview` 会得到
 * `{"preview":"..."}` 这种二次包装的字符串，所以先识别并拆包。
 */
function toResumedPreview(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const shaped = value as { preview?: unknown };
    if (typeof shaped.preview === 'string') return shaped.preview;
  }
  return buildPreview(value);
}

function errorResult(request: ToolCallRequest, message: string): ToolCallResult {
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: message,
    isError: true,
    durationMs: 0,
  };
}

/** 把代码产出的 Promise 套上预算；超时后置中止标记并拒绝。 */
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

export async function handleCodeRunTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, rawInput, executionContext } = ctx;

  // 整体停用开关。必须与 `tool-definitions` 的工具面过滤同时存在：只隐藏定义
  // 挡不住手工构造的请求（历史会话重放、第三方客户端），只拦执行又会让模型
  // 看到一个必然失败的工具。
  if (isCodeRunDisabled()) {
    return errorResult(
      request,
      'run_code 已被当前部署禁用（OPENAWORK_DISABLE_RUN_CODE=1）。请改用 batch 或单条工具调用。',
    );
  }

  const codeValue = rawInput.code;
  if (typeof codeValue !== 'string' || codeValue.trim().length === 0) {
    return errorResult(request, 'run_code 需要一个非空的 code（JavaScript 函数体）。');
  }
  if (codeValue.length > CODE_RUN_MAX_CODE_CHARS) {
    return errorResult(
      request,
      `run_code 的 code 有 ${codeValue.length} 字符，超过 ${CODE_RUN_MAX_CODE_CHARS} 上限。` +
        '请拆成多次调用，或把大段文本用 write 落盘再由代码读取。',
    );
  }

  const requestedTimeout =
    typeof rawInput.timeoutMs === 'number' ? rawInput.timeoutMs : CODE_RUN_TIMEOUT_DEFAULT_MS;
  const timeoutMs = Math.min(Math.max(Math.trunc(requestedTimeout), 1), CODE_RUN_TIMEOUT_MAX_MS);

  const calls: CodeRunCallRecord[] = [];
  const progressStates: BatchSubToolProgress[] = [];
  const logs: string[] = [];
  let pendingRequestId: string | undefined;
  let callCount = 0;
  let degradedCalls = 0;
  let abortedReason: string | undefined;

  const onProgress = executionContext?.onBatchProgress;
  const emitProgress = () => {
    if (!onProgress) return;
    const completedCount = progressStates.filter((state) => state.status !== 'running').length;
    onProgress([...progressStates], completedCount, progressStates.length);
  };

  const resumedPool = new ResumedSubCallPool(
    (executionContext?.resumeCompletedSubCalls ?? []).map((entry) => ({
      identity: entry.identity,
      output: {
        preview: toResumedPreview(entry.output),
        isError: entry.isError,
        durationMs: entry.durationMs,
      },
    })),
  );

  const pushLog = (level: string, args: unknown[]): void => {
    if (logs.length >= CODE_RUN_LOG_MAX_ENTRIES) return;
    const line = `[${level}] ${args.map((arg) => formatLogArg(arg)).join(' ')}`;
    logs.push(
      line.length <= CODE_RUN_LOG_LINE_MAX_CHARS
        ? line
        : `${line.slice(0, CODE_RUN_LOG_LINE_MAX_CHARS)}…`,
    );
  };

  const invokeTool = async (toolNameRaw: unknown, parametersRaw?: unknown): Promise<unknown> => {
    const tool = typeof toolNameRaw === 'string' ? toolNameRaw.trim() : '';
    if (!tool) throw new Error('tools.call(name, parameters) 需要一个非空的工具名。');
    if (abortedReason) throw new Error(`run_code 已中止：${abortedReason}`);
    if (callCount >= CODE_RUN_MAX_TOOL_CALLS) {
      throw new Error(
        `单次 run_code 最多 ${CODE_RUN_MAX_TOOL_CALLS} 次工具调用，已用尽。` +
          '请收敛循环条件后重试，或改用 batch 分批执行。',
      );
    }

    const index = callCount;
    callCount += 1;
    const parameters = toParameters(parametersRaw);
    const identity = buildSubCallIdentity(tool, parameters);
    progressStates[index] = { index, tool, status: 'running' };
    emitProgress();

    const settle = (record: CodeRunCallRecord): void => {
      calls.push(record);
      progressStates[index] = {
        index,
        tool,
        status: record.isError ? 'error' : 'completed',
        output: record.preview,
        isError: record.isError,
        ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      };
      emitProgress();
    };

    if (CODE_RUN_DISALLOWED.has(tool)) {
      const reason =
        tool === 'run_code' || tool === 'batch'
          ? `${tool} 不能作为 run_code 的子调用：嵌套编排会让审批上下文无法追踪。请把它拆到顶层单独发起。`
          : `${tool} 需要独立的权限审计与审批流，不能在 run_code 内执行。请把它拆到顶层单独发起。`;
      settle({ tool, identity, status: 'skipped', isError: true, preview: reason });
      throw new Error(reason);
    }

    const resumed = resumedPool.take(identity);
    if (resumed) {
      const cached = (resumed.output ?? {}) as {
        preview?: unknown;
        isError?: unknown;
        durationMs?: unknown;
      };
      const preview = typeof cached.preview === 'string' ? cached.preview : '';
      const isError = cached.isError === true;
      degradedCalls += 1;
      settle({
        tool,
        identity,
        status: isError ? 'error' : 'completed',
        isError,
        preview,
        ...(typeof cached.durationMs === 'number' ? { durationMs: cached.durationMs } : {}),
        resumed: true,
      });
      // 上一次已经真正执行过：这里**不能**再跑一遍（`write` / `bash` 会被做第二次）。
      // 代价是拿不到全文（上次只落了预览），因此显式打 `__resumed` 标记，
      // 让代码与模型都知道该数据可能不完整。
      return { __resumed: true, preview, isError };
    }

    const startedAt = Date.now();
    const subRequest: ToolCallRequest = {
      toolCallId: `${request.toolCallId}:code:${index}`,
      toolName: tool,
      rawInput: parameters,
    };

    let result: ToolCallResult;
    try {
      result = await ctx.executeNestedTool({ executionContext, request: subRequest });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logGatewayWarn(`[run_code] 子工具 ${tool}（#${index}）执行抛错：${message}`);
      settle({
        tool,
        identity,
        status: 'error',
        isError: true,
        preview: message,
        durationMs: Date.now() - startedAt,
      });
      throw new Error(`工具 ${tool} 执行失败：${message}`);
    }

    if (result.pendingPermissionRequestId) {
      pendingRequestId = result.pendingPermissionRequestId;
      abortedReason = `子调用 ${tool} 正在等待用户批准`;
      settle({
        tool,
        identity,
        status: 'pending',
        isError: true,
        preview: `${tool} 等待用户批准后才会执行。`,
      });
      throw new Error(
        `${tool} 需要用户批准，run_code 已暂停。批准后重新提交即可继续；` +
          '已完成的子调用不会重复执行。',
      );
    }

    settle({
      tool,
      identity,
      status: result.isError ? 'error' : 'completed',
      isError: result.isError,
      preview: buildPreview(result.output),
      durationMs: Date.now() - startedAt,
    });

    if (result.isError) {
      throw new Error(`工具 ${tool} 返回错误：${buildPreview(result.output)}`);
    }
    return result.output;
  };

  /**
   * `tools` 代理。
   *
   * 两种写法都要支持：`tools.call('read', {...})` 与 `tools.read({...})`。
   * **必须显式挡掉 `then`**：否则 `await tools`（或任何 await 到该对象的路径）
   * 会把它当成 thenable 去调用 `tools.then(...)`，返回一个函数后 await 永远不落定。
   */
  const toolsProxy = new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property !== 'string') return undefined;
        if (property === 'then') return undefined;
        if (property === 'call') {
          return (name: unknown, parameters?: unknown) => invokeTool(name, parameters);
        }
        return (parameters?: unknown) => invokeTool(property, parameters);
      },
    },
  );

  const consoleShim = {
    log: (...args: unknown[]) => pushLog('log', args),
    info: (...args: unknown[]) => pushLog('info', args),
    warn: (...args: unknown[]) => pushLog('warn', args),
    error: (...args: unknown[]) => pushLog('error', args),
    debug: (...args: unknown[]) => pushLog('debug', args),
  };

  const startedAt = Date.now();
  let produced: unknown;
  let sandboxError: string | undefined;
  try {
    // 独立 realm：`process` / `require` / 宿主全局都不在这个上下文里。
    const context = createContext(
      { tools: toolsProxy, console: consoleShim },
      { name: 'run_code' },
    );
    // 包成 async IIFE：既允许代码里直接 `await`，又让 `return` 成为结论出口。
    // `timeout` 只覆盖**同步**前缀（`while (true) {}` 这类必须靠它才能中断）；
    // 异步部分由外层 `withTimeout` 兜。
    const returned = runInContext(`(async () => {\n${codeValue}\n})()`, context, {
      filename: 'run_code.js',
      timeout: timeoutMs,
    }) as unknown;
    const elapsed = Date.now() - startedAt;
    const remaining = Math.max(timeoutMs - elapsed, 1);
    produced = await withTimeout(Promise.resolve(returned), remaining, () => {
      abortedReason = `执行超过 ${timeoutMs}ms 预算`;
    });
  } catch (error) {
    sandboxError = error instanceof Error ? error.message : String(error);
  }

  const isError = pendingRequestId !== undefined || sandboxError !== undefined;
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: {
      ok: !isError,
      result: sandboxError === undefined ? clipResult(produced) : { error: sandboxError },
      logs,
      calls,
      totalCalls: callCount,
      degradedCalls,
    },
    isError,
    durationMs: Date.now() - startedAt,
    ...(pendingRequestId ? { pendingPermissionRequestId: pendingRequestId } : {}),
  };
}
