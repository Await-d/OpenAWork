/**
 * 事件派发：把「一次 agent 生命周期事件」变成「跑哪些 hook、跑完怎么解释」。
 *
 * ## 与权限阶梯的关系（**最重要的一条**）
 *
 * `PreToolUse` 只能在权限阶梯**已经判定为放行之后**追加一道拒绝，**永远不能**把一次本该
 * 被拒的调用变成放行：
 *
 * ```
 * 权限阶梯（通配 deny → 作用域 deny → ask → allow）
 *   └─ allow 之后 → dispatchHookEvent('PreToolUse') → exit 2 则改成拒绝
 * ```
 *
 * 反过来接（先跑 hook，hook 放行就跳过权限）等于给用户配置文件一个「绕过审批」的后门——
 * 而 hooks 文件是**仓库内容**，会随 clone 而来。`exit 2 = deny` 是单向的，这一点不可动摇。
 *
 * ## 退出码语义
 *
 * | 事件 | exit 0 | exit 2 | 其它非零 | 超时 / spawn 失败 |
 * | --- | --- | --- | --- | --- |
 * | `PreToolUse` | 放行 | **拒绝** | 放行（记录） | 放行（记录） |
 * | `PostToolUse` / `Stop` / `SubagentStop` | 通过 | 记录 | 记录 | 记录 |
 * | `UserPromptSubmit` / `SessionStart` | 通过 | 记录 | 记录 | 记录 |
 *
 * **只有 `PreToolUse` 的 exit 2 有阻断力**。`PostToolUse` 想阻断时工具已经执行完了，阻断
 * 没有意义（文件已经写了），只能靠把失败写进日志让用户看见。超时一律 fail open：hook 卡住
 * 不该让整个 agent 停摆，而「卡住」与「明确拒绝」是两件事——前者是配置写错，后者是用户的
 * 意图表达。
 *
 * ## 为什么逐个串行而不是并发
 *
 * 同一事件的多个 hook 之间可能有顺序依赖（先 lint 再 typecheck），而并发会让输出交错、
 * 也让「第一个 exit 2 就停」失去意义。串行代价可接受：hook 是用户自己写的短脚本，
 * `PreToolUse` 默认超时 5s 已足够。
 */

import { logGatewayInfo, logGatewayWarn } from '../infra/gateway-logger.js';
import { discoverHooks, selectHooksForEvent, type DiscoverHooksInput } from './discovery.js';
import { buildHookPayload } from './payload.js';
import { runHookCommand } from './runner.js';
import type {
  HookDispatchResult,
  HookEvent,
  HookExecutionRecord,
  HookRunResult,
  HookSpec,
} from './types.js';

/**
 * 总开关：`1` / `true` 时整条 hooks 链被摘掉。
 *
 * 排障用——hook 是用户配置的任意 shell 命令，一旦某条把网关拖慢或反复失败，
 * 用户需要一个不依赖改配置文件的出口（配置文件本身可能就在触发问题）。
 */
export const DISABLE_HOOKS_ENV = 'OPENAWORK_DISABLE_HOOKS';

/** `PreToolUse` 的「拒绝」退出码（对齐 Claude Code / Cursor 的既有约定）。 */
export const PRETOOLUSE_DENY_EXIT_CODE = 2;

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

/** 开关是否生效（每次调用都读环境，便于测试与运行期切换）。 */
export function isHooksDisabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return isTruthyEnvFlag(env[DISABLE_HOOKS_ENV]);
}

export interface DispatchHookEventInput {
  readonly event: HookEvent;
  readonly sessionId?: string | null;
  readonly workspaceRoot?: string | null;
  /** 工具事件必填：用于 `matcher` 匹配与载荷。 */
  readonly toolName?: string;
  readonly toolInput?: unknown;
  readonly toolResult?: unknown;
  readonly toolResultIsError?: boolean;
  /** `UserPromptSubmit` 的用户输入。 */
  readonly prompt?: string;
  /** `Stop` 的本轮终态。 */
  readonly outcome?: 'completed' | 'cancelled' | 'error';
  /** 整轮被停止时连带杀掉在跑的 hook。 */
  readonly signal?: AbortSignal;
  /** 覆盖发现输入（测试用）。 */
  readonly discovery?: DiscoverHooksInput;
  /** 覆盖 `process.env`（开关与逃生门）。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** 无 hook 时的常量结果：调用方不必判空，`allowed` 恒为 `true`。 */
const EMPTY_RESULT: HookDispatchResult = {
  allowed: true,
  records: [],
};

function describeFailure(result: HookRunResult): string | null {
  if (result.spawnError !== undefined) {
    return `hook 进程无法启动：${result.spawnError}`;
  }
  if (result.timedOut) {
    return 'hook 执行超时，已杀进程组';
  }
  if (result.exitCode === null) {
    return 'hook 未产生退出码（进程被信号杀死？）';
  }
  if (result.exitCode !== 0) {
    return `hook 以退出码 ${result.exitCode} 结束`;
  }
  return null;
}

/**
 * 跑单条 hook 并归一成执行记录。
 *
 * `stderr` 优先作为失败原因：hook 作者把解释写在 stderr 是通用约定（`echo "..." >&2`），
 * 而 `stdout` 往往是被管道消费的正常输出。两者都空时退回一句通用文案——记录里必须有
 * 可读的失败原因，否则用户只知道「失败了」。
 */
async function runOneHook(
  spec: HookSpec,
  input: DispatchHookEventInput,
): Promise<{ record: HookExecutionRecord; result: HookRunResult }> {
  const payload = buildHookPayload({
    event: input.event,
    sessionId: input.sessionId ?? null,
    workspaceRoot: input.workspaceRoot ?? null,
    toolName: input.toolName,
    toolInput: input.toolInput,
    toolResult: input.toolResult,
    toolResultIsError: input.toolResultIsError,
    prompt: input.prompt,
    outcome: input.outcome,
  });

  const startedAt = performance.now();
  const result = await runHookCommand({
    command: spec.command,
    timeoutMs: spec.timeoutMs,
    payload,
    cwd: input.workspaceRoot ?? null,
    event: input.event,
    hookName: spec.name,
    sessionId: input.sessionId ?? null,
    workspaceRoot: input.workspaceRoot ?? null,
    signal: input.signal,
  });
  const durationMs = Math.round(performance.now() - startedAt);

  const failure = describeFailure(result);
  const record: HookExecutionRecord = {
    name: spec.name,
    event: input.event,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs,
    failure,
  };
  return { record, result };
}

/**
 * 派发一次事件。
 *
 * 永不 reject：hook 是用户配置的任意脚本，它失败不该让 agent 回合失败。所有异常都收成
 * `allowed: true` + 一条 `records`（或一条 warn 日志）。
 */
export async function dispatchHookEvent(
  input: DispatchHookEventInput,
): Promise<HookDispatchResult> {
  const env = input.env ?? process.env;
  if (isHooksDisabled(env)) {
    return EMPTY_RESULT;
  }

  let discovered: ReturnType<typeof discoverHooks>;
  try {
    discovered = discoverHooks({ ...input.discovery, env });
  } catch (error) {
    // 发现阶段抛错（磁盘异常 / 权限）：按「没有 hooks」处理。
    logGatewayWarn('[hooks] 配置发现失败，本次事件跳过全部 hook', {
      event: input.event,
      errorName: error instanceof Error ? error.name : 'unknown',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return EMPTY_RESULT;
  }

  // 配置告警只在**有 hook 要跑**时打：一个语法错误的 hooks 文件不该在每一次
  // 工具调用上重复刷同一行日志（`PreToolUse` 的频率是每次工具调用）。
  const selected = selectHooksForEvent(discovered.specs, input.event, input.toolName);
  if (selected.length === 0) {
    return EMPTY_RESULT;
  }

  for (const warning of discovered.warnings) {
    logGatewayWarn(warning, { event: input.event });
  }

  const records: HookExecutionRecord[] = [];
  for (const spec of selected) {
    if (input.signal?.aborted === true) {
      // 整轮被停止：剩下的 hook 不必再跑，也不记为失败（是调用方主动取消）。
      break;
    }

    const { record, result } = await runOneHook(spec, input);
    records.push(record);

    if (record.failure === null) {
      logGatewayInfo(`[hooks] ${spec.name} 通过`, {
        event: input.event,
        durationMs: record.durationMs,
        source: spec.source,
      });
      continue;
    }

    const isDenial = input.event === 'PreToolUse' && result.exitCode === PRETOOLUSE_DENY_EXIT_CODE;

    if (isDenial) {
      // 拒绝原因优先取 stderr（hook 作者写给人看的那段），空则退回 stdout，
      // 再空则用一句说明——`denyReason` 会进工具结果回给模型，不能是空串。
      const reason = result.stderr.trim() || result.stdout.trim() || `${spec.name} 拒绝了本次调用`;
      logGatewayWarn(`[hooks] ${spec.name} 拒绝 ${input.toolName ?? '本次调用'}`, {
        event: input.event,
        exitCode: result.exitCode,
        durationMs: record.durationMs,
        source: spec.source,
      });
      return { allowed: false, denyReason: reason, denyHookName: spec.name, records };
    }

    logGatewayWarn(`[hooks] ${spec.name} 未通过`, {
      event: input.event,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      failure: record.failure,
      source: spec.source,
      // 非拒绝路径只记日志、不改判定：工具已经执行完了（PostToolUse），
      // 或这条事件本身没有阻断语义（Stop / SessionStart / UserPromptSubmit）。
      stderrPreview: result.stderr.trim().slice(0, 500),
    });
  }

  return { allowed: true, records };
}
