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
import { logGatewayInfo, logGatewayWarn } from '../../../infra/gateway-logger.js';
import {
  CODE_RUN_CALL_PREVIEW_CHARS,
  CODE_RUN_DISALLOWED,
  CODE_RUN_LOG_LINE_MAX_CHARS,
  CODE_RUN_LOG_MAX_ENTRIES,
  CODE_RUN_MAX_CALL_RECORDS,
  CODE_RUN_MAX_CODE_CHARS,
  CODE_RUN_MAX_READ_TOOL_CALLS,
  CODE_RUN_MAX_TOOL_CALLS,
  CODE_RUN_READ_ONLY_TOOLS,
  type CodeRunFailureKind,
  CODE_RUN_RESULT_MAX_CHARS,
  CODE_RUN_TIMEOUT_DEFAULT_MS,
  CODE_RUN_TIMEOUT_MAX_MS,
  isCodeRunDisabled,
} from '../../code-tools.js';
import { getCodeRuntimeProvider } from '../code-runtime/index.js';
import { consumePendingCodeRun, recordPendingCodeRun } from '../code-runtime/parked-run-shadow.js';
import { grantCodeRunDelegation } from '../code-runtime/code-run-delegation.js';
import { revokeCodeRunDelegation } from '../code-runtime/code-run-delegation.js';
import { scanCodeSubCalls } from '../code-runtime/sub-call-scan.js';
import { spillSubCallOutput } from '../sub-call-output-spill.js';
import type { SandboxHandlerContext } from '../context.js';
import {
  buildReplayDivergenceNotice,
  detectReplayDivergence,
} from '../code-runtime/replay-divergence.js';
import { decideOrdinalReuse } from '../code-runtime/replay-ordinal.js';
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
function clipResult(value: unknown): { value: unknown; invalid: boolean } {
  if (value === undefined) return { value: null, invalid: false };
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? 'null';
  } catch {
    // 循环引用 / BigInt 之类：程序跑完了，但结论读不出来。交给调用方落成
    // `invalid-output`，而不是静默返回一句提示字符串装作成功。
    return { value: null, invalid: true };
  }
  if (serialized.length <= CODE_RUN_RESULT_MAX_CHARS) return { value, invalid: false };
  return {
    value: `${serialized.slice(0, CODE_RUN_RESULT_MAX_CHARS)}…（结论已截断，共 ${serialized.length} 字符）`,
    invalid: false,
  };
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

/**
 * 从续跑条目里取出「已还原的真值」。
 *
 * 形状由 `sub-call-output-spill` 定义：`{ kind, value }`。没有全文落盘时返回
 * `undefined`，调用方回退到 preview 并计一次降级。
 */
function readRestoredFullValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const shaped = value as { kind?: unknown; value?: unknown };
  if (shaped.kind !== 'string' && shaped.kind !== 'json') return undefined;
  return shaped.value;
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

  // 走到 handler 说明外层 `run_code` 的审批已通过：把「本次执行覆盖哪些子工具」
  // 登记下来。只登记静态可见的名字 —— 动态拼出来的名字不在清单里，子调用仍会
  // 逐次请求批准（fail-closed）。
  grantCodeRunDelegation({
    toolCallId: request.toolCallId,
    tools: scanCodeSubCalls(codeValue).names,
  });

  const requestedTimeout =
    typeof rawInput.timeoutMs === 'number' ? rawInput.timeoutMs : CODE_RUN_TIMEOUT_DEFAULT_MS;
  const timeoutMs = Math.min(Math.max(Math.trunc(requestedTimeout), 1), CODE_RUN_TIMEOUT_MAX_MS);

  const calls: CodeRunCallRecord[] = [];
  const progressStates: BatchSubToolProgress[] = [];
  const logs: string[] = [];
  /** 因超限被省略的日志条数；>0 时以 `logsTruncated` 显式回报。 */
  let droppedLogs = 0;
  let pendingRequestId: string | undefined;
  /** 首个失败/中止原因。脚本在第一次失败处就中止，因此「首个」即唯一有效的那个。 */
  let failureKind: CodeRunFailureKind | undefined;
  let callCount = 0;
  /** 只读 / 有副作用分开计数：两者额度不同，混在一起就退化成统一上限。 */
  let readOnlyCallCount = 0;
  let sideEffectCallCount = 0;
  /** 因明细封顶而未落 `calls[]` 的条数。 */
  let droppedCallRecords = 0;
  let degradedCalls = 0;
  /** 本次**真正执行过**（非续跑）的副作用工具名：重放不一致判定的第二个条件。 */
  const executedSideEffectTools = new Set<string>();
  /**
   * 本次执行到第几个副作用子调用（只读不占号）。
   *
   * 与重建侧（`readResumeSideEffectCalls`）必须同口径计数，否则序号对不上：
   * 那边统计「全部副作用调用（含 error / skipped）」，这边也是在执行前就 +1。
   */
  let sideEffectOrdinal = -1;
  const resumeSideEffectCalls = executionContext?.resumeSideEffectCalls;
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
        // 必须把落盘真值一起搬进来：消费方靠它把「预览」还原成原对象
        // （「read」 拿到的是对象、「grep」 拿到的是结构化结果）。漏搬这一项，
        // 全文落盘就只写不读 —— 重放拿到的永远是截断预览。
        full: (entry.output as { full?: unknown } | null | undefined)?.full,
      },
    })),
  );

  // 委派上下文必须随每次嵌套调用透传：权限阶梯靠它判断「外层已批准覆盖该子工具」。
  const nestedExecutionContext =
    executionContext === undefined
      ? undefined
      : { ...executionContext, codeRunDelegation: { toolCallId: request.toolCallId } };

  const pushLog = (level: string, args: unknown[]): void => {
    // 超限**不得静默丢弃**：模型会以为自己看全了日志，进而基于残缺信息下结论。
    // 只计数，最后以 `logsTruncated` 显式回报（与 DSH 的 `outputTruncated` 同口径：
    // 截断是展示层限制，既不取消执行，也不得伪装成完整输出）。
    if (logs.length >= CODE_RUN_LOG_MAX_ENTRIES) {
      droppedLogs += 1;
      return;
    }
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
    // 预算按副作用分档：未登记的工具一律按有副作用算（fail-closed），
    // 因此新增工具不会静默继承放宽后的只读额度。
    const isReadOnly = CODE_RUN_READ_ONLY_TOOLS.has(tool);
    const usedCalls = isReadOnly ? readOnlyCallCount : sideEffectCallCount;
    const callBudget = isReadOnly ? CODE_RUN_MAX_READ_TOOL_CALLS : CODE_RUN_MAX_TOOL_CALLS;
    if (usedCalls >= callBudget) {
      failureKind ??= 'call-limit';
      throw new Error(
        `单次 run_code 最多 ${callBudget} 次${isReadOnly ? '只读' : '有副作用'}工具调用，已用尽。` +
          '请收敛循环条件后重试，或改用 batch 分批执行。',
      );
    }
    if (isReadOnly) readOnlyCallCount += 1;
    else sideEffectCallCount += 1;
    if (!isReadOnly) sideEffectOrdinal += 1;

    const index = callCount;
    callCount += 1;
    const parameters = toParameters(parametersRaw);
    const identity = buildSubCallIdentity(tool, parameters);
    progressStates[index] = { index, tool, status: 'running' };
    emitProgress();

    const settle = (record: CodeRunCallRecord): void => {
      // 明细封顶：这些记录会原样进 tool_result（模型可见）。只读额度放宽到 400 后，
      // 不封顶就是 ~120KB 的上下文炸弹。超出部分只计数，总量仍由 `totalCalls` 表达。
      if (calls.length < CODE_RUN_MAX_CALL_RECORDS) {
        calls.push(record);
      } else {
        droppedCallRecords += 1;
      }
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
      failureKind ??= 'blocked-tool';
      throw new Error(reason);
    }

    // 副作用优先按**序号**复用：指纹在参数不确定时必然失配，而重复执行不可逆。
    // 只读不走这条路（见 replay-ordinal.ts：序号错位会交出错误数据）。
    const ordinalDecision = decideOrdinalReuse({
      isReadOnly,
      ordinal: sideEffectOrdinal,
      tool,
      prior: resumeSideEffectCalls,
    });
    if (ordinalDecision.kind === 'diverged') {
      const reason =
        `重放路径分叉：上次第 ${sideEffectOrdinal + 1} 个副作用调用是「` +
        `${ordinalDecision.priorTool}」，这次却是「${tool}」。` +
        '脚本结构在两次执行之间发生了变化，为避免把副作用做到错误的对象上，已中止。' +
        '请把副作用调用移出 run_code，或让脚本的控制流不依赖执行期数据。';
      settle({ tool, identity, status: 'skipped', isError: true, preview: reason });
      failureKind ??= 'replay-divergence';
      throw new Error(reason);
    }
    if (ordinalDecision.kind === 'reuse') {
      const prior = ordinalDecision.entry;
      // 从池里取走同一条：既避免它算进「残留」被误判成重放不一致，
      // 也顺带拿到池里携带的落盘真值（序号记忆本身只带 preview）。
      const pooled = resumedPool.take(prior.identity);
      const cached = (pooled?.output ?? {}) as {
        preview?: unknown;
        isError?: unknown;
        durationMs?: unknown;
        full?: unknown;
      };
      const restoredFull = readRestoredFullValue(cached.full);
      const preview =
        typeof cached.preview === 'string'
          ? cached.preview
          : typeof prior.output === 'string'
            ? prior.output
            : '';
      const isError = cached.isError === true || prior.isError;
      // 落盘命中时**不算降级**：拿回的是真值，不是预览。
      if (restoredFull === undefined) degradedCalls += 1;
      settle({
        tool,
        identity,
        status: isError ? 'error' : 'completed',
        isError,
        preview,
        ...(prior.durationMs === undefined ? {} : { durationMs: prior.durationMs }),
        resumed: true,
      });
      return restoredFull === undefined ? { __resumed: true, preview, isError } : restoredFull;
    }

    const resumed = resumedPool.take(identity);
    if (resumed) {
      const cached = (resumed.output ?? {}) as {
        preview?: unknown;
        isError?: unknown;
        durationMs?: unknown;
        full?: unknown;
      };
      const preview = typeof cached.preview === 'string' ? cached.preview : '';
      const isError = cached.isError === true;
      // 落盘命中时**不算降级**：拿回的是真值（对象仍是对象），不是预览。
      // 只有落盘缺失（首次运行前就中断 / 文件被 7 天清理）才回退 preview 并计降级。
      const restoredFull = readRestoredFullValue(cached.full);
      if (restoredFull === undefined) {
        degradedCalls += 1;
      }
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
      // 落盘命中就把真值交回脚本；否则只能给预览，并显式打 `__resumed` 标记，
      // 让代码与模型都知道该数据可能不完整。
      return restoredFull === undefined ? { __resumed: true, preview, isError } : restoredFull;
    }

    if (!isReadOnly) executedSideEffectTools.add(tool);

    const startedAt = Date.now();
    const subRequest: ToolCallRequest = {
      toolCallId: `${request.toolCallId}:code:${index}`,
      toolName: tool,
      rawInput: parameters,
    };

    let result: ToolCallResult;
    try {
      result = await ctx.executeNestedTool({
        executionContext: nestedExecutionContext,
        request: subRequest,
      });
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
      failureKind ??= 'pending-approval';
      // 记下来供下一次进入时验证 id 是否稳定（只是标记，不停放执行）。
      recordPendingCodeRun(request.toolCallId);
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
          '已完成的子调用不会重复执行 —— 前提是**参数与上次完全一致**（靠参数指纹识别）。' +
          '用时间戳/随机数构造的参数会被当成新调用再执行一遍，重跑时请改成稳定值。',
      );
    }

    // 全文落盘（**不进模型上下文**）：重放时脚本才能拿回真值，而不是 300 字符预览。
    // 写失败只会告警并返回 null —— 这是加速层，不能让工具执行因此失败。
    spillSubCallOutput({
      sessionId: ctx.sessionId,
      toolCallId: request.toolCallId,
      index,
      output: result.output,
    });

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

  // 影子探针（零行为改动）：上一次这个 toolCallId 若因审批挂起过，命中即证明
  // 「恢复派发能拿到同一个 id」—— 这是 parked-run 方案成立的前提。
  // 只打日志、不改任何执行分支；命中率低说明前提不成立，见
  // docs/architecture/ptc-no-replay-plan.md 的止损线。
  if (consumePendingCodeRun(request.toolCallId)) {
    logGatewayInfo('[run_code] parked-run 影子命中', {
      sessionId: ctx.sessionId,
      toolCallId: request.toolCallId,
    });
  }

  const startedAt = Date.now();
  // 执行交给可替换的基底（见 `code-runtime/`）。handler 只负责三件与基底无关的事：
  // 注入什么全局、超时后置什么中止标记、结论怎么裁剪。
  const runtimeResult = await getCodeRuntimeProvider().run({
    code: codeValue,
    timeoutMs,
    globals: { tools: toolsProxy, console: consoleShim },
    onTimeout: () => {
      abortedReason = `执行超过 ${timeoutMs}ms 预算`;
    },
    // 独立进程基底靠这条把子调用送回宿主执行；vm 基底忽略它。
    invokeTool: (toolName, parameters) => invokeTool(toolName, parameters),
  });
  const sandboxError = runtimeResult.error;
  const produced = runtimeResult.value;
  if (runtimeResult.failure !== undefined) {
    failureKind ??= runtimeResult.failure;
  }

  // 执行已终结（没有待批准交互）就立即回收委派：不依赖 TTL 过期，把授权窗口压到最短。
  // 有 pending 时必须保留 —— 批准后的重放还要靠它，否则整段代码会被逐条重新询问。
  if (pendingRequestId === undefined) {
    revokeCodeRunDelegation(request.toolCallId);
  }

  const clipped = sandboxError === undefined ? clipResult(produced) : null;
  if (clipped?.invalid === true) {
    failureKind ??= 'invalid-output';
  }

  // 重放不一致：上次已完成的副作用调用这次没被取回，而是重新执行了。
  // 判据要求「残留 + 本轮真的执行过同名副作用工具」，两条同时成立才报，
  // 避免把「脚本在更早处又停下」误判成重复执行。
  const replayDivergence = detectReplayDivergence({
    leftovers: resumedPool.remainingIdentities(),
    executedSideEffectTools,
  });
  const replayDivergenceNotice =
    replayDivergence.length === 0 ? undefined : buildReplayDivergenceNotice(replayDivergence);
  if (replayDivergenceNotice !== undefined) {
    failureKind ??= 'replay-divergence';
  }

  const invalidOutputMessage = '代码返回值无法序列化为 JSON，结论不可读；请只返回可序列化的值。';
  // `invalid-output` 也算失败：程序跑完了但结论不可读，给一个 ok:true 的空壳更误导人。
  const isError =
    pendingRequestId !== undefined ||
    sandboxError !== undefined ||
    failureKind === 'invalid-output' ||
    // 副作用可能已经重复执行过：必须以失败呈现，否则模型会把结果当成正常结论继续。
    failureKind === 'replay-divergence';
  const failureMessage =
    sandboxError ??
    (failureKind === 'invalid-output' ? invalidOutputMessage : undefined) ??
    (failureKind === 'replay-divergence' ? replayDivergenceNotice : undefined);
  const resultValue =
    sandboxError !== undefined
      ? { error: sandboxError }
      : clipped !== null && clipped.invalid
        ? { error: invalidOutputMessage }
        : (clipped?.value ?? null);

  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: {
      ok: !isError,
      result: resultValue,
      logs,
      logsTruncated: droppedLogs,
      calls,
      callsTruncated: droppedCallRecords,
      totalCalls: callCount,
      degradedCalls,
      ...(replayDivergence.length === 0
        ? {}
        : { replayDivergence: { calls: replayDivergence, notice: replayDivergenceNotice } }),
      ...(failureKind === undefined || failureMessage === undefined
        ? {}
        : { failure: { kind: failureKind, message: failureMessage } }),
    },
    isError,
    durationMs: Date.now() - startedAt,
    ...(pendingRequestId ? { pendingPermissionRequestId: pendingRequestId } : {}),
  };
}
