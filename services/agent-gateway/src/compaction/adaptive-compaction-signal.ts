/**
 * 自适应压缩信号（P2 内核）—— **纯函数 + 进程内 EWMA，暂未接线**。
 *
 * 现状（`compaction-parity-contract.ts:127`）的触发点是**只由窗口派生**的：
 * `autoCompactThreshold = min(contextWindow − buffer, percent·effective, ratio·effective)`，
 * 判定只有 `usedTokens >= threshold` 一条。它看不到三件事：
 *
 *   1. **增长速度** —— 刚涨 2K 与刚涨 80K 用同一个阈值，无法预判「下一轮会不会撞墙」；
 *   2. **信息密度** —— 工具密集会话（单条 tool_result 数十 K）与纯文本会话同阈值；
 *   3. **轮次** —— 无可压缩历史时也会触发。
 *
 * 本模块把这三项做成可断言的输入，输出 `shouldCompact` + `reason`。
 *
 * **接线口径（用户配置优先）**：`orchestrator` 只在用户**未显式配置**任何阈值项
 * （`autoCompactThresholdRatio` / `compactionSettings.buffer` / `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`）
 * 时才采信本模块；任一显式配置存在即走原有的 `hasReachedAutoCompactionThreshold`。
 * 因此已配置用户的行为零变化，自适应只是「未配置用户的默认值」。
 *
 * 为什么 growth 放进程内 Map 而不是 session metadata：每轮写 `sessions.metadata_json`
 * 会推进 `gateway_revisions`，把 `GET /sessions` 的 304 优化整片打掉（见 gateway
 * AGENTS.md 的「不要用服务端心跳推进 updated_at」）。代价是进程重启后归零 ——
 * 此时 `readRoundGrowth` 返回 0，判定自动退化为 `pressure` 兜底，不会漏压。
 */

import {
  defaultCompactionBufferTokens,
  normalizeCompactionUsage,
  type CompactionTokenUsage,
} from './compaction-parity-contract.js';
import {
  MAX_PRESERVE_RECENT_TOKENS,
  MIN_PRESERVE_RECENT_TOKENS,
} from './compaction-tail-budget.js';

/** EWMA 平滑系数：0.3 约等于「最近 3 轮的增量占七成权重」。 */
const GROWTH_EWMA_ALPHA = 0.3;

/** 缓冲下限占窗口的比例：低于它就等于没有提前量。 */
const BUFFER_FLOOR_SHARE = 0.12;

/**
 * 增长缓冲的上限占窗口比例。
 *
 * 必须**大于**既有余量（15%），否则增长项永远压不过既有余量、自适应形同虚设。
 * 50% 意味着最快的会话也不会早于窗口一半就压缩。
 */
const BUFFER_CEIL_SHARE = 0.5;

/** 增长预测的倍数：用「未来 3 轮」的量级决定缓冲。 */
const GROWTH_LOOKAHEAD_ROUNDS = 3;

/** 硬兜底：慢增长 / 零增长会话也必须在窗口 90% 前压缩。 */
const HARD_PRESSURE_RATIO = 0.9;

/** 工具密集会话的提前触发点：占比高说明单条结果就够撑满一轮。 */
const TOOL_DENSE_RATIO = 0.6;
/**
 * `tool-density` 分支生效所需的最低压力。
 *
 * 导出供调用方做「预取门槛」：低于它时即便工具占比 100% 也不会提前压，
 * 因此没必要为算 `toolRatio` 付一次全量历史查询。
 */
export const TOOL_DENSE_PRESSURE = 0.65;

/** preserve 预算的密度缩放区间。 */
const PRESERVE_SHARE_MIN = 0.08;
const PRESERVE_SHARE_MAX = 0.25;

/** preserve 上限的窗口比例与其绝对值夹取范围。 */
const PRESERVE_CEIL_SHARE = 0.25;
const PRESERVE_CEIL_MAX_TOKENS = 200_000;

export interface AdaptiveCompactionInput {
  /** 上一轮归一化后的总 token（input + output + reasoning + cache）。 */
  readonly usedTokens: number;
  /** 有效上下文窗口（已含挡位 / 探底值）。 */
  readonly contextWindow: number;
  /** 必须留给回复的输出空间。 */
  readonly outputReserve: number;
  /**
   * 当前窗口内的轮次（user 消息数）。
   * 缺省表示「未知」——**不设门槛**，而不是当成 0 把压缩永久关掉。
   */
  readonly turns?: number;
  /**
   * 当前窗口内的消息总条数。
   * 缺省表示「未知」——不设门槛。调用方可用
   * `requestPrefix.messageFingerprints.length` 零成本取得。
   */
  readonly messageCount?: number;
  /**
   * 工具结果 token 占比 [0,1]。
   * 缺省 / 0 表示「未采集」——`tool-density` 分支因此不会命中。
   */
  readonly toolRatio?: number;
  /** 进程内 EWMA 的每轮增量；0 表示未知（进程刚启动 / 首轮）。 */
  readonly growthTokens: number;
}

export type AdaptiveCompactionReason = 'growth' | 'pressure' | 'tool-density' | 'none';

export interface AdaptiveCompactionDecision {
  readonly shouldCompact: boolean;
  readonly reason: AdaptiveCompactionReason;
  /** 当前用量占窗口比例 [0,∞)。 */
  readonly pressure: number;
  /** 预测的下一轮用量。 */
  readonly projectedTokens: number;
  /** 触发点（窗口 token 数）。 */
  readonly softCeiling: number;
  /** 本次解析采用的预留余量。 */
  readonly adaptiveBuffer: number;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 解析自适应触发点与判定。
 *
 * 不变量（由 `__tests__/compaction/adaptive-compaction-signal.test.ts` 守护）：
 * - `softCeiling ∈ [window − 0.50·window, window − max(0.15·window, 16K)]`
 *   —— 即「不晚于既有 85% 阈值，最早不早于窗口一半」
 * - `growthTokens` 单调增 ⇒ `softCeiling` 单调不增（增长越快越早压）
 * - `growthTokens === 0` 时判定完全由 `pressure` / `toolRatio` 决定
 */
export function resolveAdaptiveCompactionDecision(
  input: AdaptiveCompactionInput,
): AdaptiveCompactionDecision {
  const contextWindow = nonNegative(input.contextWindow);
  const outputReserve = nonNegative(input.outputReserve);
  const usedTokens = nonNegative(input.usedTokens);
  const growth = nonNegative(input.growthTokens);
  const toolRatio = clamp(input.toolRatio ?? 0, 0, 1);

  // 窗口不可用时不做任何判定：宁可交给上游溢出路径，也不要拿 0 除。
  if (contextWindow <= 0) {
    return {
      shouldCompact: false,
      reason: 'none',
      pressure: 0,
      projectedTokens: usedTokens,
      softCeiling: 0,
      adaptiveBuffer: 0,
    };
  }

  // 既有余量（max(15%, 16K)）是**下界**：自适应只能更早压，不得更晚。
  // 否则等于把 D2「窗口 70% 触发」的防护悄悄放松 —— 那条防护是为「单条超大
  // tool_result 在本轮就发出」准备的。
  const legacyBuffer = defaultCompactionBufferTokens(contextWindow);
  const adaptiveBuffer = Math.max(
    outputReserve,
    legacyBuffer,
    Math.min(growth * GROWTH_LOOKAHEAD_ROUNDS, contextWindow * BUFFER_CEIL_SHARE),
    contextWindow * BUFFER_FLOOR_SHARE,
  );
  // 触发点以 **window** 为基准（与既有 `contextWindow − buffer` 同构）。
  // 若改用 `hardCeiling − buffer` 会双重扣减 outputReserve，使自适应恒早于既有阈值，
  // 「不松于既有」的等价性随之失效。
  const softCeiling = Math.max(0, contextWindow - adaptiveBuffer);
  const projectedTokens = usedTokens + Math.min(growth, contextWindow * 0.5);
  const pressure = usedTokens / contextWindow;

  // 无历史可摘时不压：压了也是空转，还会白付一次往返。
  // 只有调用方确实给出该信号时才判定——未知不等于 0（把未知当 0 会让压缩永不触发）。
  if (
    (input.turns !== undefined && input.turns < 2) ||
    (input.messageCount !== undefined && input.messageCount < 6)
  ) {
    return {
      shouldCompact: false,
      reason: 'none',
      pressure,
      projectedTokens,
      softCeiling,
      adaptiveBuffer,
    };
  }

  // 判定顺序即优先级，**不可调换**：`projected >= softCeiling` 在 growth=0 时
  // 等价于 `used >= softCeiling`，若放在最前会把 `pressure` 与 `tool-density`
  // 两个分支全部吃掉（softCeiling 恒 ≤ 0.88·window < 0.90·window），使它们成为
  // 死代码、`reason` 也永远报 'growth'。因此硬兜底最先、密度次之、增长最后。
  if (pressure >= HARD_PRESSURE_RATIO) {
    return {
      shouldCompact: true,
      reason: 'pressure',
      pressure,
      projectedTokens,
      softCeiling,
      adaptiveBuffer,
    };
  }

  if (toolRatio >= TOOL_DENSE_RATIO && pressure >= TOOL_DENSE_PRESSURE) {
    return {
      shouldCompact: true,
      reason: 'tool-density',
      pressure,
      projectedTokens,
      softCeiling,
      adaptiveBuffer,
    };
  }

  if (projectedTokens >= softCeiling) {
    return {
      shouldCompact: true,
      reason: 'growth',
      pressure,
      projectedTokens,
      softCeiling,
      adaptiveBuffer,
    };
  }

  return {
    shouldCompact: false,
    reason: 'none',
    pressure,
    projectedTokens,
    softCeiling,
    adaptiveBuffer,
  };
}

/**
 * 自适应 preserve 预算：按窗口比例缩放，并用密度修正比例。
 *
 * 现状 `DEFAULT_AUTOMATIC_PRESERVE_RECENT_TOKENS = 13_000` 是常量：1M 窗口只保留
 * 1.3%、128K 窗口保留 10% —— 同一策略在两种窗口下语义完全不同，且小窗口反而更
 * 慷慨。这里改成「窗口 × 比例」，比例随密度在 8%~25% 之间插值：单条消息平均 token
 * 越大（信息越密），保留越多。
 */
export function resolveAdaptivePreserveTokens(input: {
  readonly contextWindow: number;
  readonly messageCount: number;
  readonly usedTokens: number;
}): number {
  const contextWindow = nonNegative(input.contextWindow);
  if (contextWindow <= 0) return MIN_PRESERVE_RECENT_TOKENS;

  const messageCount = Math.max(1, nonNegative(input.messageCount));
  const density = nonNegative(input.usedTokens) / messageCount;
  // 单条消息平均占到窗口 2% 即视为「极密」，密度分归零（保留比例拉到上限）。
  const densityScore = clamp(1 - density / (contextWindow * 0.02), 0, 1);
  const share = PRESERVE_SHARE_MIN + (PRESERVE_SHARE_MAX - PRESERVE_SHARE_MIN) * (1 - densityScore);

  const ceiling = clamp(
    contextWindow * PRESERVE_CEIL_SHARE,
    MAX_PRESERVE_RECENT_TOKENS,
    PRESERVE_CEIL_MAX_TOKENS,
  );
  return clamp(
    Math.floor(contextWindow * share),
    MIN_PRESERVE_RECENT_TOKENS,
    Math.max(MIN_PRESERVE_RECENT_TOKENS, ceiling),
  );
}

// ---------------------------------------------------------------------------
// 进程内增长 EWMA
// ---------------------------------------------------------------------------

interface GrowthEntry {
  readonly ewma: number;
  readonly lastUsed: number;
}

const growthBySession = new Map<string, GrowthEntry>();

/** 记录一轮的用量，更新该会话的每轮增量 EWMA。 */
export function recordRoundUsage(sessionId: string, usedTokens: number): void {
  if (sessionId.length === 0) return;
  const used = nonNegative(usedTokens);
  const previous = growthBySession.get(sessionId);
  if (!previous) {
    // 首轮没有增量可比，只记基线。
    growthBySession.set(sessionId, { ewma: 0, lastUsed: used });
    return;
  }
  const delta = used - previous.lastUsed;
  // 负增量（压缩 / 分支回退）按 0 计：增长预测不该被「刚压过」拉成负数。
  const sample = delta > 0 ? delta : 0;
  const ewma = GROWTH_EWMA_ALPHA * sample + (1 - GROWTH_EWMA_ALPHA) * previous.ewma;
  growthBySession.set(sessionId, { ewma, lastUsed: used });
}

/**
 * 便捷采样入口：直接吃上游 usage（内部归一化）。
 *
 * 收口在这里而不是让调用方各自 `normalizeCompactionUsage`：`stream.ts` 与
 * `stream-runtime.ts` 两处必须用同一口径采样，否则同一会话在两条路径间切换时
 * growth 会跳变。
 */
export function recordRoundUsageFromUsage(sessionId: string, usage: CompactionTokenUsage): void {
  recordRoundUsage(sessionId, normalizeCompactionUsage(usage).totalTokens);
}

/** 读该会话的每轮增量 EWMA；未知返回 0（判定退化为 pressure 兜底）。 */
export function readRoundGrowth(sessionId: string): number {
  return growthBySession.get(sessionId)?.ewma ?? 0;
}

/** 会话删除 / 压缩提交后清理，避免 Map 无界增长。 */
export function resetRoundGrowth(sessionId: string): void {
  growthBySession.delete(sessionId);
}

/** 仅供测试：清空全部条目。 */
export function __resetAllRoundGrowthForTest(): void {
  growthBySession.clear();
}
