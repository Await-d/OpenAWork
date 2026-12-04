/**
 * 请求工作流日志的落库策略。
 *
 * 背景：`runtime/request-workflow.ts` 的 `flushRequestWorkflow` 会在**每个** HTTP 请求
 * 收尾时 INSERT 一行 `request_workflow_logs`（含整棵 step 树的 `workflow_json`）。
 * 网关是 bun 单进程 + 同步 `bun:sqlite` + `busy_timeout=5000`，因此这意味着**连只读
 * 轮询接口也各自带一次 SQLite 写事务**，与 agent 回合的 run-event 写抢同一把 WAL 写锁。
 * 前端侧栏 30s、`/status` 3s、`/recovery` 1s 这类轮询一多，写事务就与「会话数」成正比
 * 增长——这是「多会话并发就卡」的第二大共性放大源。
 *
 * 策略（默认 `sampled`）：只保留**排障真正需要**的两类请求。
 *  - `statusCode >= 400`：失败请求必须留，否则线上问题无从回溯；
 *  - `durationMs >= 阈值`（默认 200ms）：慢请求必须留，这是定位「卡在哪一步」的唯一线索。
 * 其余成功且快的请求不落库。stdout 的结构化 workflow 日志**不受影响**（
 * `WorkflowLogger.flush` 仍对每个请求打印），所以「实时看日志」的排障方式不退化。
 *
 * **唯一例外是 499（客户端在响应写回前关闭连接）**。它不是失败：SPA 切会话 /
 * effect 清理 / 取消轮询都会走到它，容器（nginx 等）也用它表示「上游还在写、
 * 对端已走」。按 `error-status` 落库意味着**每次切换会话都写一行 SQLite**（同步
 * `bun:sqlite`，与 agent 回合的 run-event 抢同一把 WAL 写锁），全部收益为零。
 * 但它仍参与慢请求判定——真正「服务端慢到客户端放弃」的记录会因为
 * `durationMs` 超标而保留下来，那才是需要排查的那一类。
 *
 * 为什么不用随机采样率：随机会让「我刚操作了，日志里却没有」变成无法解释的现象。
 * 这里的两条规则是确定性的、可预期的——要么它失败了，要么它慢，否则它一定不在表里。
 *
 * 开关（进程级，重启生效）：
 *  - `OPENAWORK_WORKFLOW_LOG=all`（亦接受 `1` / `true` / `on`）：恢复逐请求全量落库；
 *  - `OPENAWORK_WORKFLOW_LOG=off`（亦接受 `0` / `false` / `none`）：完全不落库；
 *  - 缺省或其它取值：`sampled`。
 *  - `OPENAWORK_WORKFLOW_LOG_SLOW_MS`：`sampled` 下的慢请求阈值（正整数，默认 200，
 *    上限 60000）。
 */

export type RequestWorkflowLogMode = 'sampled' | 'all' | 'off';

/** 默认的「慢请求」阈值（ms）。与 SLOW_SQL_WARN_MS 同一量级，覆盖绝大多数抖动。 */
export const DEFAULT_REQUEST_WORKFLOW_LOG_SLOW_MS = 200;

/** 阈值上限：再往上调等于「几乎不记慢请求」，不如直接用 `off`。 */
export const MAX_REQUEST_WORKFLOW_LOG_SLOW_MS = 60_000;

export type RequestWorkflowLogReason =
  'mode-all' | 'mode-off' | 'error-status' | 'slow' | 'client-closed' | 'sampled-out';

/**
 * 客户端在响应写回前关闭了连接。
 *
 * 这个值是 **HTTP 状态码层面的惯例**（nginx 起的头，现为事实标准），不是本项目
 * 自定义的错误码：它描述的是传输层事实（对端不再接收），与「服务端处理失败」
 * 完全不同。两处必须共用同一个常量：`onRequestAbort` → `flushRequestWorkflow`
 * 写它，落库策略读它判定「不要按失败留档」。
 */
export const CLIENT_CLOSED_REQUEST_STATUS = 499;

export interface RequestWorkflowLogDecision {
  readonly persist: boolean;
  readonly reason: RequestWorkflowLogReason;
}

export interface RequestWorkflowLogPolicySnapshot {
  readonly mode: RequestWorkflowLogMode;
  readonly slowThresholdMs: number;
  /** 便于前端 / 运维直接判断「这张表现在大概会有什么」。 */
  readonly persistsAllRequests: boolean;
  readonly persistsFailedRequests: boolean;
  readonly persistsSlowRequests: boolean;
}

type EnvLike = Readonly<Record<string, string | undefined>>;

function readEnv(env?: EnvLike): EnvLike {
  return env ?? globalThis.process?.env ?? {};
}

function normaliseToken(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export function resolveRequestWorkflowLogMode(env?: EnvLike): RequestWorkflowLogMode {
  const token = normaliseToken(readEnv(env)['OPENAWORK_WORKFLOW_LOG']);
  if (token === 'all' || token === '1' || token === 'true' || token === 'on') {
    return 'all';
  }
  if (token === 'off' || token === '0' || token === 'false' || token === 'none') {
    return 'off';
  }
  return 'sampled';
}

export function resolveRequestWorkflowLogSlowThresholdMs(env?: EnvLike): number {
  const raw = readEnv(env)['OPENAWORK_WORKFLOW_LOG_SLOW_MS'];
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_REQUEST_WORKFLOW_LOG_SLOW_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_REQUEST_WORKFLOW_LOG_SLOW_MS;
  }
  return Math.min(parsed, MAX_REQUEST_WORKFLOW_LOG_SLOW_MS);
}

/**
 * 判定单个请求是否落库。纯函数：时长与状态码由调用方传入，便于单测锁死规则。
 */
export function decideRequestWorkflowLogPersistence(input: {
  readonly durationMs: number;
  readonly mode: RequestWorkflowLogMode;
  readonly slowThresholdMs: number;
  readonly statusCode: number;
}): RequestWorkflowLogDecision {
  if (input.mode === 'off') {
    return { persist: false, reason: 'mode-off' };
  }
  if (input.mode === 'all') {
    return { persist: true, reason: 'mode-all' };
  }

  // 499 不得走 `error-status` 分支：它是高频的正常动作（切会话 / 取消轮询），
  // 而每次落库都是一次同步 SQLite 写事务。慢的 499 仍会被下面的 `slow` 收下。
  const isClientClosed = input.statusCode === CLIENT_CLOSED_REQUEST_STATUS;
  if (!isClientClosed && Number.isInteger(input.statusCode) && input.statusCode >= 400) {
    return { persist: true, reason: 'error-status' };
  }

  const durationMs = Number.isFinite(input.durationMs) ? input.durationMs : 0;
  if (durationMs >= input.slowThresholdMs) {
    return { persist: true, reason: 'slow' };
  }

  return { persist: false, reason: isClientClosed ? 'client-closed' : 'sampled-out' };
}

/** 供诊断接口 / 运维自检展示当前生效策略。 */
export function describeRequestWorkflowLogPolicy(env?: EnvLike): RequestWorkflowLogPolicySnapshot {
  const mode = resolveRequestWorkflowLogMode(env);
  return {
    mode,
    slowThresholdMs: resolveRequestWorkflowLogSlowThresholdMs(env),
    persistsAllRequests: mode === 'all',
    persistsFailedRequests: mode === 'all' || mode === 'sampled',
    persistsSlowRequests: mode === 'all' || mode === 'sampled',
  };
}
