/**
 * parked-run 注册表：让 `run_code` 的执行在审批期间**挂起而不是被丢弃**。
 *
 * 背景与完整推导见 `docs/architecture/ptc-no-replay-plan.md` 与
 * `.agentdocs/workflow/261208-PTC执行模型演进方案.md` §3.2。
 *
 * ## 它解决什么
 *
 * 旧路径：子调用撞审批 → 整个 `run_code` 返回 `pending` → 用户批准 →
 * **重放整段代码** → 靠参数指纹跳过已完成的子调用。指纹由参数推导，
 * 参数不稳定（时间戳 / 先读后写）就必然失配 → 副作用做第二遍（D1）。
 *
 * 新路径：子调用撞审批 → 执行体挂在 deferred 上、注册表持有引用 → handler 返回
 * `pending` → 用户批准 → 恢复请求**投递结果**，执行体从挂起点继续 →
 * **代码没有被重跑**，所以「参数是否漂移」这个问题不存在。
 *
 * ## 三条不变量（改这个文件前先读）
 *
 * - **INV-1 投递只生效一次**：`awaitApproval` 的 `finally` 会清空 `resolveGate`，
 *   所以第二次 `deliver` 打在已 settle 的 Promise 上是 no-op。条目本身**不**在
 *   `take` 时摘表 —— 执行体可能还有后续审批点，摘了表会让下一个恢复请求找不到它。
 * - **INV-2 只在挂起时可恢复**：`takeParkedCodeRun` 要求 `pending` 存在。
 *   执行体已经越过审批点（或已结束）时返回 `undefined`，调用方回退到重放路径。
 *   这是当前恢复协议能做到的最强校验 —— 恢复请求只带 `toolCallId`，不带
 *   `permissionRequestId`，因此无法比对「批准的是不是同一次子调用」。
 * - **INV-3 dispose 必须打断**：`dispose` 要 reject 挂起点，让执行体在下一次子调用
 *   处快速失败。只从表里删掉而不打断，会让程序继续跑完并继续产生副作用 ——
 *   比 D1 更隐蔽（D1 至少留下 `calls[]` 痕迹）。
 *
 * ## 为什么默认关闭
 *
 * 挂起执行占内存与执行资源。共享网关要先观察真实流量（T-01 的影子探针数据）
 * 再决定是否打开，见 `parked-run-shadow.ts`。
 */

import type { ToolCallResult } from '@openAwork/agent-core';
import { logGatewayInfo } from '../../../infra/gateway-logger.js';

/** 开关：只有显式设为 `1` 才启用。默认关闭。 */
export const PARKED_RUN_ENV_KEY = 'OPENAWORK_PTC_PARKED_RUN';

/** 挂起条目的存活时间。与影子探针同口径，避免两套 TTL。 */
export const PARKED_RUN_TTL_MS = 10 * 60 * 1000;

/**
 * 同时挂起的执行数上限。
 *
 * 取值理由：每个挂起条目占住一个未完成的 `run_code`（含 vm context 与闭包状态），
 * 量级与 `codegraph_index` 的专项额度相当。超出后**拒绝新挂起并降级到重放**，
 * 而不是排队 —— 排队会让「批准后等很久」变成新的不确定性。
 */
export const PARKED_RUN_MAX_CONCURRENT = 8;

export type ParkedRunOutcome = 'approved' | 'denied';

/** 当前挂起的子调用（供恢复时确认「执行体确实停在这里」）。 */
export interface ParkedRunPending {
  readonly tool: string;
  readonly identity: string;
  /**
   * 正在等待的那条权限请求 id。
   *
   * 唯一的用途是**拒绝时能精确找到它**：恢复派发只在批准路径发生
   * （`replayBlockedToolCalls` 的 `replayCalls` 只在批准时填充），所以用户拒绝后
   * 不会有任何请求回来唤醒这次执行。没有这个字段，拒绝后只能等 TTL（10 分钟）——
   * 期间它占住一个 vm context 与一个并发名额（上限 8），连续拒绝几次就会把后续
   * 执行全部挤到重放路径。
   */
  readonly permissionRequestId: string;
}

/**
 * 首个信号：让 handler 决定「立即返回 pending」还是「等执行体跑完」。
 *
 * `pending` 携带**已组装好的** `ToolCallResult`：执行体撞审批时自己构造它，
 * 注册表只负责转交。这样 handler 不需要读执行体的内部状态（那些全是闭包局部量）。
 */
export type ParkedRunSignal =
  { readonly kind: 'pending'; readonly result: ToolCallResult } | { readonly kind: 'settled' };

/** 交给执行体的控制面。执行体只应通过它感知「审批」这一外部事件。 */
export interface ParkedRunControls {
  /**
   * 撞审批时调用：把 pending 结果交给请求 1，然后挂起直到恢复 / 丢弃。
   *
   * - `approved`：调用方应**重试**那个子调用（批准已落库，权限阶梯会放行）。
   * - `denied`：调用方应抛错中止。
   * - 抛出：条目已被丢弃（TTL / 会话删除 / 并发上限），调用方不得继续执行。
   */
  awaitApproval(input: {
    pending: ParkedRunPending;
    buildPendingResult: () => ToolCallResult;
  }): Promise<ParkedRunOutcome>;
}

export interface ParkedCodeRun {
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly createdAt: number;
  /** 挂起中的子调用；未挂起时为 `undefined`。 */
  readonly pending: ParkedRunPending | undefined;
  /**
   * 等**下一个**信号。
   *
   * 刻意不是一次性 Promise：执行体可能有**多个**审批点（脚本里两个 `write` 各撞
   * 一次）。恢复请求投递批准后 body 继续跑，可能又撞下一个审批 —— 那时它必须能再
   * 拿到一个 `pending` 信号，否则那个 HTTP 请求会一直挂到超时，而条目已经不在表里，
   * 下一次恢复只能走重放，两个执行体并存。
   */
  nextSignal(): Promise<ParkedRunSignal>;
  /** 执行体。resolve 即最终 `ToolCallResult`；reject 表示执行体自身故障。 */
  readonly body: Promise<ToolCallResult>;
  /** 投递审批结果。重复调用是 no-op（INV-1 已由 `takeParkedCodeRun` 保证）。 */
  deliver(outcome: ParkedRunOutcome): void;
  /** 丢弃：reject 挂起点，让执行体快速失败（INV-3）。 */
  dispose(reason: string): void;
}

interface ParkedEntry {
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly createdAt: number;
  pending: ParkedRunPending | undefined;
  /** 挂起点的 settle 句柄。执行体尚未挂起时为 `undefined`。 */
  resolveGate: ((outcome: ParkedRunOutcome) => void) | undefined;
  rejectGate: ((error: Error) => void) | undefined;
  /** 已丢弃原因；非 `undefined` 时任何新的挂起都必须立刻失败。 */
  disposedReason: string | undefined;
  /** 执行体。创建后立刻赋值 —— 恢复路径靠它拿最终结果。 */
  body: Promise<ToolCallResult> | undefined;
  /** 已产生但还没被消费的信号（恢复请求可能比事件晚到）。 */
  queuedSignal: ParkedRunSignal | undefined;
  /** 正在等下一个信号的一方。同一时刻至多一个。 */
  signalWaiter: ((signal: ParkedRunSignal) => void) | undefined;
}

const entries = new Map<string, ParkedEntry>();

/**
 * 投递一个信号。
 *
 * 「先存后投」两种顺序都要支持：信号可能早于等待方产生（请求 1 撞审批时没人
 * 在等 —— 它就是产生信号的那一方），也可能晚于等待方（恢复请求先到、body 随后
 * 又撞下一个审批）。
 */
function emitSignal(entry: ParkedEntry, signal: ParkedRunSignal): void {
  const waiter = entry.signalWaiter;
  if (waiter !== undefined) {
    entry.signalWaiter = undefined;
    waiter(signal);
    return;
  }
  entry.queuedSignal = signal;
}

/** 等下一个信号：有存货就立即兑现，否则挂起等待。 */
function nextSignal(entry: ParkedEntry): Promise<ParkedRunSignal> {
  const queued = entry.queuedSignal;
  if (queued !== undefined) {
    entry.queuedSignal = undefined;
    return Promise.resolve(queued);
  }
  return new Promise<ParkedRunSignal>((resolve) => {
    entry.signalWaiter = resolve;
  });
}

/**
 * 刻意吞掉 rejection 的 handler。
 *
 * 只用于消掉 `unhandledRejection`：执行体可能在「已经没人关心它」之后才失败
 * （请求 1 早已返回 pending）。原 Promise 仍是 rejected，恢复路径 `await body`
 * 照样能拿到错误 —— 这里不是「吞掉错误」，只是避免进程级告警。
 */
const ignoreRejection = (): undefined => undefined;

/** 惰性清理：不建定时器（注册表不该在网关里留永久句柄）。 */
function pruneExpired(nowMs: number): void {
  for (const [toolCallId, entry] of entries) {
    if (nowMs - entry.createdAt < PARKED_RUN_TTL_MS) continue;
    entries.delete(toolCallId);
    entry.disposedReason = 'parked-run TTL 到期';
    entry.rejectGate?.(new Error('run_code 的停放已超时，请重新提交'));
  }
}

/** 当前是否启用 parked-run。 */
export function isParkedRunEnabled(
  env: Record<string, string | undefined> = globalThis.process?.env ?? {},
): boolean {
  return env[PARKED_RUN_ENV_KEY]?.trim() === '1';
}

/** 观测用：当前挂起条目数（测试与诊断）。 */
export function parkedRunCount(): number {
  return entries.size;
}

/**
 * 停放一次执行。
 *
 * 返回 `undefined` 表示**当前无法停放**（并发已达上限），调用方应降级到重放路径。
 * 这里刻意不抛错：停放是优化，不是正确性前提 —— 降级路径本来就存在且必须保留。
 */
export function parkCodeRun(input: {
  toolCallId: string;
  sessionId: string;
  start: (controls: ParkedRunControls) => Promise<ToolCallResult>;
  now?: () => number;
}): ParkedCodeRun | undefined {
  const now = input.now ?? Date.now;
  const createdAt = now();
  pruneExpired(createdAt);

  if (entries.size >= PARKED_RUN_MAX_CONCURRENT) {
    logGatewayInfo(
      `[run_code] parked-run 已达并发上限（${PARKED_RUN_MAX_CONCURRENT}），本次降级到重放路径。`,
    );
    return undefined;
  }

  const entry: ParkedEntry = {
    toolCallId: input.toolCallId,
    sessionId: input.sessionId,
    createdAt,
    pending: undefined,
    resolveGate: undefined,
    rejectGate: undefined,
    disposedReason: undefined,
    body: undefined,
    queuedSignal: undefined,
    signalWaiter: undefined,
  };
  entries.set(input.toolCallId, entry);

  const controls: ParkedRunControls = {
    awaitApproval: async ({ pending, buildPendingResult }) => {
      if (entry.disposedReason !== undefined) {
        throw new Error(`run_code 的停放已被丢弃（${entry.disposedReason}），不得继续执行`);
      }
      entry.pending = pending;
      // 先把 pending 结果交给请求 1 —— 必须在挂起**之前**，否则请求 1 会一直等到
      // 审批完成才返回，用户根本看不到「待批准」。
      emitSignal(entry, { kind: 'pending', result: buildPendingResult() });
      try {
        return await new Promise<ParkedRunOutcome>((resolve, reject) => {
          entry.resolveGate = resolve;
          entry.rejectGate = reject;
        });
      } finally {
        entry.pending = undefined;
        entry.resolveGate = undefined;
        entry.rejectGate = undefined;
      }
    },
  };

  const body = input.start(controls);
  // 执行体可能在「已经没人关心它」之后才失败（请求 1 已返回 pending）。
  // 这里挂一个空 catch 只为消掉 unhandledRejection —— 原 Promise 仍是 rejected，
  // 恢复路径 `await body` 照样能拿到错误。
  body.catch(ignoreRejection);

  const tracked = body.then(
    (result) => {
      entries.delete(input.toolCallId);
      emitSignal(entry, { kind: 'settled' });
      return result;
    },
    (error: unknown) => {
      entries.delete(input.toolCallId);
      emitSignal(entry, { kind: 'settled' });
      throw error;
    },
  );
  // `tracked` 同样需要兜底：它的 rejection 会被恢复路径 await，但若没人恢复
  // （用户一直不批准直到 TTL），它就是无主的。
  tracked.catch(ignoreRejection);
  entry.body = tracked;

  return {
    toolCallId: input.toolCallId,
    sessionId: input.sessionId,
    createdAt,
    get pending() {
      return entry.pending;
    },
    nextSignal: () => nextSignal(entry),
    body: tracked,
    deliver: (outcome) => {
      entry.resolveGate?.(outcome);
    },
    dispose: (reason) => {
      entries.delete(input.toolCallId);
      entry.disposedReason = reason;
      // INV-3：必须 reject 挂起点。只删表会让执行体继续跑到结束。
      entry.rejectGate?.(new Error(`run_code 的停放已被丢弃（${reason}）`));
    },
  };
}

/**
 * 取出一个**处于挂起态**的条目（INV-1 + INV-2）。
 *
 * 返回 `undefined` 的三种情形，调用方都**必须**回退到重放路径：
 * 1. 表里没有（网关重启 / TTL 已清 / 从未停放）；
 * 2. 执行体不在挂起态（已越过审批点或已结束）—— INV-2；
 * 3. 条目已被丢弃。
 *
 * **刻意不摘表**：执行体可能还有后续审批点。摘了表，第二次撞审批时恢复请求就
 * 找不到它 —— 那个 HTTP 请求会一直挂在 `await body` 上直到超时，同时旧重放路径
 * 会被另一条恢复请求触发，两个执行体并存。条目由 `tracked` 在 body 真正结束时
 * 删除，以及 TTL / dispose 兜底。
 *
 * INV-1 因此收窄为「**投递只生效一次**」：`awaitApproval` 的 `finally` 会把
 * `resolveGate` 清空，第二次 `deliver` 打在一个已 settle 的 Promise 上是 no-op。
 */
export function takeParkedCodeRun(
  toolCallId: string,
  nowMs: number = Date.now(),
): ParkedCodeRun | undefined {
  pruneExpired(nowMs);
  const entry = entries.get(toolCallId);
  if (entry === undefined) return undefined;
  if (entry.disposedReason !== undefined) return undefined;
  if (entry.pending === undefined || entry.resolveGate === undefined) return undefined;
  // 走到这里 `body` 必然已赋值：`awaitApproval` 执行过 ⇒ `start()` 已返回 ⇒ tracked 已挂上。
  const body = entry.body;
  if (body === undefined) return undefined;

  const resolveGate = entry.resolveGate;
  return {
    toolCallId: entry.toolCallId,
    sessionId: entry.sessionId,
    createdAt: entry.createdAt,
    pending: entry.pending,
    nextSignal: () => nextSignal(entry),
    body,
    deliver: (outcome) => resolveGate(outcome),
    dispose: (reason) => {
      entry.disposedReason = reason;
      entry.rejectGate?.(new Error(`run_code 的停放已被丢弃（${reason}）`));
    },
  };
}

/**
 * 按会话批量丢弃。会话停止 / 删除时调用。
 *
 * 为什么必须显式做：`run_code` 的挂起条目不会被 HTTP 层取消 —— 它挂在注册表里，
 * 只有 TTL 能清。会话结束后继续跑完，副作用会落在一个「已经不该再有动作」的会话上。
 */
export function disposeParkedRunsBySession(sessionId: string, reason: string): number {
  const disposed = disposeMatching((entry) => entry.sessionId === sessionId, reason);
  if (disposed > 0) {
    logGatewayInfo(`[run_code] 会话 ${sessionId} 结束，已丢弃 ${disposed} 个挂起执行。`);
  }
  return disposed;
}

/**
 * 按权限请求 id 批量丢弃。
 *
 * 用户拒绝后，该执行不可能再被批准 —— 恢复派发只在**批准**时发生，所以不会有任何
 * 请求回来唤醒它。不在这里主动丢弃，条目就会挂到 TTL 才清，期间占住一个 vm context
 * 与一个并发名额（上限 `PARKED_RUN_MAX_CONCURRENT`）。连续拒绝几次就会把后续执行
 * 全部挤到重放路径 —— 那是功能退化，不是「降级但等价」。
 *
 * 只按 `pending.permissionRequestId` 匹配：执行体已经越过审批点时 `pending` 为
 * `undefined`，此时它正在跑或已跑完，不该被拒绝事件误杀。
 */
export function disposeParkedRunsByPermissionRequests(
  permissionRequestIds: ReadonlySet<string>,
  reason: string,
): number {
  if (permissionRequestIds.size === 0) return 0;
  const disposed = disposeMatching((entry) => {
    const requestId = entry.pending?.permissionRequestId;
    return requestId !== undefined && permissionRequestIds.has(requestId);
  }, reason);
  if (disposed > 0) {
    logGatewayInfo(`[run_code] 权限请求被拒绝，已丢弃 ${disposed} 个挂起执行。`);
  }
  return disposed;
}

/** 共用的丢弃实现：摘表 + 标记 + **打断执行体**（INV-3）。 */
function disposeMatching(matches: (entry: ParkedEntry) => boolean, reason: string): number {
  let disposed = 0;
  for (const [toolCallId, entry] of entries) {
    if (!matches(entry)) continue;
    entries.delete(toolCallId);
    entry.disposedReason = reason;
    entry.rejectGate?.(new Error(`run_code 的停放已被丢弃（${reason}）`));
    disposed += 1;
  }
  return disposed;
}

/** 测试专用：清空注册表。生产代码不得调用。 */
export function resetParkedRunsForTest(): void {
  for (const entry of entries.values()) {
    entry.disposedReason = 'test reset';
    entry.rejectGate?.(new Error('run_code 的停放已被丢弃（test reset）'));
  }
  entries.clear();
}
