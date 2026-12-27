/**
 * agent 回合的全局并发闸门。
 *
 * 背景：`routes/stream.ts` 此前**没有任何并发控制**——N 个会话同时发消息就是 N 个完整
 * agent 回合并行压在同一进程上。而网关是 bun 单进程 + 同步 `bun:sqlite`：每次
 * run-event 落库、每次工具调用的状态回写都在事件循环上排队，并发回合数一多，所有 SSE
 * 推送与 HTTP 请求一起变慢（用户体感就是「同时开 5 个以上会话页面就开始卡」）。
 *
 * 与其让 N 个回合并行把彼此拖慢，不如把并发固定在「这台机器真能同时跑好的数量」，其余
 * 排队。这是一个**刻意的取舍**：第 5 个会话会等而不是一起变卡。
 *
 * 两类优先级（不可合并）：
 *  - `interactive`：用户在自己的会话里发起的回合。**默认直接豁免闸门**（不取槽、不排队、
 *    不登记 `queuedSessionIds`）——优先级只决定入队顺序、不预留槽位，所以只要后台把 N 格
 *    占满，用户点发送照样得等，而「界面显示排队中」是最难向用户解释的体验。
 *    想恢复旧行为（交互也排队）用 `OPENAWORK_SESSION_CONCURRENCY_LIMITS_INTERACTIVE=1`。
 *  - `background`：网关内部请求（`isGatewayInternalRequestKey`：cron、渠道入站、
 *    子代理唤醒、handoff、待发队列自动续跑等）。这类流量会**自动累积**（子代理完成会唤醒
 *    父会话、父会话又派生子代理；定时任务到点齐发），没有上界，所以继续受闸门约束。
 *
 * 队列取槽顺序是「interactive 队列优先，其次 background」，且**只有在两个队列都空**时
 * 新请求才直接取槽——否则持续的 background 流量会把 interactive 请求一直挤到队尾。
 * （该顺序只在显式开启交互限流的场景下才看得到。）
 *
 * 连后台也不排队：`OPENAWORK_DISABLE_SESSION_RUN_CONCURRENCY=1`
 * （见 `isSessionRunConcurrencyGateDisabled`）——仅用于排障 / 单机独占，代价是所有接口
 * 一起被事件循环拖慢，默认关闭。
 *
 * 并发上限来自用户设置：设置页「连接 → 子代理 → 同时活跃上限」
 * （`user_settings.subagent_limits.maxActivePerRoot`，见 `session/session-run-concurrency-limit.ts`），
 * **不再读取环境变量**；每次请求 / drain 都重新读库，页面保存后立即生效。子代理的
 * **嵌套深度**（`maxNestingDepth`）与按任务树统计的活跃子代理数（`task/subagent-limits.ts`）
 * 仍是独立口径。
 *
 * 不设排队超时：回合一定会结束（`reserveInFlightStreamRequest` 有自己的 TTL 兜底），
 * 而超时会让「等到了却已经放弃」变成更难解释的行为。代价是**队列长度需要封顶**，
 * 满队列时直接拒绝（由调用方返回 429），避免无界堆积。
 */

type EnvLike = Readonly<Record<string, string | undefined>>;

/** 默认并发上限。取 4 是因为「5 个以上开始卡」的经验阈值再留一格余量。 */
export const DEFAULT_SESSION_RUN_CONCURRENCY = 4;

/** 并发上限的硬天花板，防止误配置把机器压垮。 */
export const MAX_SESSION_RUN_CONCURRENCY = 50;

/**
 * 团队执行层（executor / reviewer）独立并发上限默认值。
 *
 * 与通用后台/chat 的 `maxActivePerRoot` 完全分池：团队任务链使用单独计数与设置，
 * 不会挤占 chat/cron/子代理唤醒的槽位；默认 8 与 handoff 领取层默认上限对齐。
 */
export const DEFAULT_TEAM_RUN_CONCURRENCY = 8;
export const MAX_TEAM_RUN_CONCURRENCY = 16;

export function resolveTeamRunConcurrencyLimit(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_TEAM_RUN_CONCURRENCY;
  }
  const normalized = Math.floor(raw);
  if (normalized < 1) {
    return DEFAULT_TEAM_RUN_CONCURRENCY;
  }
  return Math.min(normalized, MAX_TEAM_RUN_CONCURRENCY);
}

/** 默认排队长度上限（含两类队列）。 */
export const DEFAULT_SESSION_RUN_QUEUE_LIMIT = 32;

/** 排队长度上限的硬天花板。 */
export const MAX_SESSION_RUN_QUEUE_LIMIT = 512;

export type SessionRunPriority = 'interactive' | 'background';

/** 并发上限取值函数：每次判定都重新调用（用户设置保存后立即生效）。 */
export type SessionRunLimitResolver = () => number;

export interface SessionRunSlotLease {
  /** 幂等：重复调用只释放一次。 */
  readonly release: () => void;
}

export interface SessionRunConcurrencySnapshot {
  /** 正在占用槽位的回合数（交互回合默认不占槽，因此只反映受约束的那部分）。 */
  readonly active: number;
  /**
   * 未取槽但在跑的回合数（默认豁免的交互回合 / 闸门关闭时的全部回合）。
   *
   * 它**不参与上限判定**，只为诊断口径：没有这个数，并发放开后 `/diagnostics`
   * 会显示 `active: 0` 而实际有多个回合在跑，排障时会被当成「卡住了」。
   */
  readonly activeUntracked: number;
  readonly limit: number;
  readonly queueLimit: number;
  readonly queuedInteractive: number;
  readonly queuedBackground: number;
  /** 团队执行层独立槽位：正在占用槽位的 executor/reviewer 回合数。 */
  readonly teamActive: number;
  /** 团队执行层独立上限（来自 `subagent_limits.maxActiveTeamExecutors`）。 */
  readonly teamLimit: number;
  readonly queuedTeam: number;
  /** 交互回合是否也受闸门约束（false 时 `selfQueued` 恒为 false）。 */
  readonly interactiveGated: boolean;
}

interface SlotWaiter {
  readonly pool: 'general' | 'team';
  readonly grant: (lease: SessionRunSlotLease) => void;
  /** 该等待者所属用户的并发上限来源（drain 时实时解析，页面改设置立即复查）。 */
  readonly resolveLimit: SessionRunLimitResolver;
}

const interactiveQueue: SlotWaiter[] = [];
const backgroundQueue: SlotWaiter[] = [];
const teamQueue: SlotWaiter[] = [];
/**
 * 正在等槽位的会话。
 *
 * 用于 `/status` 精确告知「本会话是在等执行槽位，而不是卡住」：排队期间请求已经占住了
 * 会话单飞锁（`reserveInFlightStreamRequest`），但**还没有** runtime thread 心跳（心跳在
 * 取槽之后才起），因此仅靠 `activeStream` 无法区分「排队」与「刚启动」——而这两者的
 * 用户体感差很多。
 */
const queuedSessionIds = new Set<string>();
let activeRuns = 0;
let teamActiveRuns = 0;
/**
 * 未取槽但在跑的回合数（只用于诊断快照 `activeUntracked`）。
 *
 * 必须与 `activeRuns` **分账**：后者是「已占用的槽位数」、直接参与上限判定，前者只是观测。
 * 把两者合并会让默认豁免的交互回合挤占后台配额（回到「交互与后台互相饿死」）。
 */
let untrackedRuns = 0;

function readEnv(env?: EnvLike): EnvLike {
  return env ?? globalThis.process?.env ?? {};
}

function readPositiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(parsed, max);
}

/**
 * 归一并发上限：非法 / 非正数回落默认值，超过硬上限截断。
 *
 * 真实取值来自数据库用户设置（`resolveSessionRunConcurrencyLimitForUser`），本函数
 * 只做数值归一，**不再读取任何环境变量**。
 */
export function resolveSessionRunConcurrencyLimit(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_SESSION_RUN_CONCURRENCY;
  }
  const normalized = Math.floor(raw);
  if (normalized < 1) {
    return DEFAULT_SESSION_RUN_CONCURRENCY;
  }
  return Math.min(normalized, MAX_SESSION_RUN_CONCURRENCY);
}

export function resolveSessionRunQueueLimit(env?: EnvLike): number {
  return readPositiveInt(
    readEnv(env)['OPENAWORK_SESSION_QUEUE_LIMIT'],
    DEFAULT_SESSION_RUN_QUEUE_LIMIT,
    MAX_SESSION_RUN_QUEUE_LIMIT,
  );
}

/**
 * 交互回合是否也受闸门约束。
 *
 * 默认 `false`：用户在自己会话里发起的回合**直接开跑**——不占用 `activeRuns` 计数、
 * 不进队列、不登记 `queuedSessionIds`，因此 `/status` 不会把用户自己的会话报成「排队中」。
 * 置 `1` / `true` 恢复旧行为（交互也排队，但仍优先于 background）。
 */
export function shouldLimitInteractiveSessionRuns(env?: EnvLike): boolean {
  const raw = readEnv(env)['OPENAWORK_SESSION_CONCURRENCY_LIMITS_INTERACTIVE'];
  return raw === '1' || raw === 'true';
}

/**
 * 整条闸门的总开关（排障 / 单机独占时使用，默认关闭）。
 *
 * 打开后所有回合（含 background）都直接开跑，等于回到「没有并发控制」的状态：N 个回合
 * 并行时同步 `bun:sqlite` 的写入会互相排队，接口与 SSE 推送一起变慢。
 */
export function isSessionRunConcurrencyGateDisabled(env?: EnvLike): boolean {
  const raw = readEnv(env)['OPENAWORK_DISABLE_SESSION_RUN_CONCURRENCY'];
  return raw === '1' || raw === 'true';
}

/**
 * 该优先级本次是否需要取槽。
 *
 * `background` 恒受约束（自动累积、无上界）；`interactive` 只在显式开启交互限流时受约束。
 */
function shouldGatePriority(priority: SessionRunPriority): boolean {
  return priority === 'background' || shouldLimitInteractiveSessionRuns();
}

/**
 * 当前并发水位快照。
 *
 * `limit` 必须由调用方传入当前用户的数据库上限（`resolveSessionRunConcurrencyLimitForUser`）；
 * 不传时回落默认值（仅供单测 / 无用户上下文的诊断）。
 */
export function readSessionRunConcurrencySnapshot(
  limit?: number | null,
  teamLimit?: number | null,
): SessionRunConcurrencySnapshot {
  return {
    active: activeRuns,
    activeUntracked: untrackedRuns,
    limit: resolveSessionRunConcurrencyLimit(limit),
    queueLimit: resolveSessionRunQueueLimit(),
    queuedInteractive: interactiveQueue.length,
    queuedBackground: backgroundQueue.length,
    teamActive: teamActiveRuns,
    teamLimit: resolveTeamRunConcurrencyLimit(teamLimit),
    queuedTeam: teamQueue.length,
    interactiveGated: shouldLimitInteractiveSessionRuns(),
  };
}

/** 该会话当前是否在等执行槽位（排队中）。 */
export function isSessionRunQueued(sessionId: string): boolean {
  return queuedSessionIds.has(sessionId);
}

function createLease(pool: 'general' | 'team' = 'general'): SessionRunSlotLease {
  let released = false;
  return {
    release: (): void => {
      if (released) {
        return;
      }
      released = true;
      if (pool === 'team') {
        if (teamActiveRuns > 0) {
          teamActiveRuns -= 1;
        }
      } else if (activeRuns > 0) {
        activeRuns -= 1;
      }
      drainQueues();
    },
  };
}

/**
 * 「不受闸门约束」的租约：不占槽、不入队，但仍计入 `untrackedRuns`（仅供诊断）。
 *
 * 与 `createLease()` 的区别不可模糊：后者会 `activeRuns -= 1`，用在未取槽的回合上会把
 * 别人的计数一起减掉 —— 最终后台计数失真，要么少算（队列被塞爆）要么归零（上限失效）。
 * 这里只动 `untrackedRuns`，且 release 幂等（多条退出路径会重复调）。
 */
function createUntrackedLease(): SessionRunSlotLease {
  untrackedRuns += 1;
  let released = false;
  return {
    release: (): void => {
      if (released) {
        return;
      }
      released = true;
      if (untrackedRuns > 0) {
        untrackedRuns -= 1;
      }
    },
  };
}

function resolvePoolLimit(pool: 'general' | 'team', resolver: SessionRunLimitResolver): number {
  const raw = resolver();
  return pool === 'team'
    ? resolveTeamRunConcurrencyLimit(raw)
    : resolveSessionRunConcurrencyLimit(raw);
}

function takeGrantableWaiter(queue: SlotWaiter[], active: number): SlotWaiter | undefined {
  const index = queue.findIndex(
    (waiter) => active < resolvePoolLimit(waiter.pool, waiter.resolveLimit),
  );
  if (index === -1) {
    return undefined;
  }
  const [waiter] = queue.splice(index, 1);
  return waiter;
}

function drainQueues(): void {
  for (;;) {
    const generalWaiter =
      takeGrantableWaiter(interactiveQueue, activeRuns) ??
      takeGrantableWaiter(backgroundQueue, activeRuns);
    if (generalWaiter !== undefined) {
      activeRuns += 1;
      generalWaiter.grant(createLease('general'));
      continue;
    }
    const teamWaiter = takeGrantableWaiter(teamQueue, teamActiveRuns);
    if (teamWaiter === undefined) {
      return;
    }
    teamActiveRuns += 1;
    teamWaiter.grant(createLease('team'));
  }
}

/**
 * 申请一个回合槽位。
 *
 * 返回 `null` 表示**队列已满**——调用方应当直接拒绝本次请求（429），不要静默排队。
 * 正常情况下返回的 lease 必须在回合收尾时 `release()`；漏调会让这个槽位永久泄漏，
 * 最终所有请求都排在这一条上。
 */
export async function acquireSessionRunSlot(input: {
  priority: SessionRunPriority;
  /** 可选：登记会话 id，供 `/status` 区分「在排队」与「刚启动」。 */
  sessionId?: string;
  /**
   * 池选择：`team` 仅用于团队 executor/reviewer 回合，使用独立计数与上限，
   * 不与通用后台/chat 回合共享槽位；缺省 `general`。
   */
  pool?: 'general' | 'team';
  /**
   * 本次回合所属用户的并发上限来源（生产传 `resolveSessionRunConcurrencyLimitForUser`
   * / 团队池传 `resolveTeamRunConcurrencyLimitForUser`）。缺省为默认上限，仅供单测。
   */
  resolveLimit?: SessionRunLimitResolver;
}): Promise<SessionRunSlotLease | null> {
  // 两种「不需要排队」的情形：闸门整体关闭，或交互回合（默认豁免）。
  // 都直接发一个不记账的租约——调用方的 `runSlot?.release()` 无需分支。
  if (isSessionRunConcurrencyGateDisabled() || !shouldGatePriority(input.priority)) {
    return createUntrackedLease();
  }

  const pool = input.pool === 'team' ? 'team' : 'general';
  const resolveLimit =
    input.resolveLimit ??
    (pool === 'team' ? () => DEFAULT_TEAM_RUN_CONCURRENCY : () => DEFAULT_SESSION_RUN_CONCURRENCY);
  const limit = resolvePoolLimit(pool, resolveLimit);
  if (pool === 'team') {
    const queuesEmpty = teamQueue.length === 0;
    if (teamActiveRuns < limit && queuesEmpty) {
      teamActiveRuns += 1;
      return createLease('team');
    }
  } else {
    const queuesEmpty = interactiveQueue.length === 0 && backgroundQueue.length === 0;
    if (activeRuns < limit && queuesEmpty) {
      activeRuns += 1;
      return createLease('general');
    }
  }

  const queueLimit = resolveSessionRunQueueLimit();
  if (interactiveQueue.length + backgroundQueue.length + teamQueue.length >= queueLimit) {
    return null;
  }

  return new Promise<SessionRunSlotLease>((grant) => {
    const sessionId = input.sessionId;
    const waiter: SlotWaiter = {
      pool,
      resolveLimit,
      grant: (lease): void => {
        // 先摘掉排队标记再交租约：不留这一拍的「已取到槽但仍报排队」窗口。
        if (sessionId !== undefined) {
          queuedSessionIds.delete(sessionId);
        }
        grant(lease);
      },
    };
    if (sessionId !== undefined) {
      queuedSessionIds.add(sessionId);
    }
    if (pool === 'team') {
      teamQueue.push(waiter);
    } else if (input.priority === 'interactive') {
      interactiveQueue.push(waiter);
    } else {
      backgroundQueue.push(waiter);
    }
  });
}

/** 仅供测试：重置计数与队列。 */
export function __resetSessionRunConcurrencyForTesting(): void {
  activeRuns = 0;
  teamActiveRuns = 0;
  untrackedRuns = 0;
  interactiveQueue.length = 0;
  backgroundQueue.length = 0;
  teamQueue.length = 0;
  queuedSessionIds.clear();
}
