import { HeldSummaryCache } from './held-summary-cache.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import type { PreparedSessionCompaction } from '../session/session-compaction.js';

/**
 * 预生成摘要的 TTL。
 *
 * **必须不小于 `heldPrepareThrottle` 的最小间隔（默认 120s）**：否则一次跑完的
 * 预生成会在「下一次允许预生成」之前就过期，节流省下的请求全部白跑 —— 压缩真正
 * 到来时缓存已空，只能再发一次同步 LLM 往返。
 *
 * 取 300s：覆盖「节流 120s + 一次压缩往返 60s + 一轮工具往返」的余量。
 * 正确性不依赖 TTL —— `getCandidate` 命中后还要用签名逐字比对，过期摘要不会被误用。
 */
const HELD_SUMMARY_TTL_MS = 300_000;

/**
 * Process-local held summaries; this cache has no persistence or session-busy dependency.
 *
 * 中断留痕：进行中的预生成被「新签名顶掉 / 会话失效 / 容量驱逐」时，上游侧看到的是
 * 连接被关闭 —— 从现象上看与「压缩预算超时」完全一样。这里把原因记进日志，
 * 让排查能直接区分两者，而不是拿端到端耗时去反推。
 *
 * `supersedeInFlight: 'detach'` 是本模块的**关键语义**（见 `HeldFlightSupersedeMode`）：
 * 预生成签名含历史哈希，而保留尾部预算随 `usedTokens` 每轮漂移，签名几乎每轮都变。
 * 若沿用默认的 `abort`，每一轮都会掐断上一轮在飞的上游请求再发一次 —— 压缩往返
 * 需要 40~60s、agent 一轮只要 20~40s，请求永远跑不完，上游侧表现就是「同一会话
 * 反复收到整份历史、每次都在生成中途被客户端断开」。`detach` 让已付费的请求跑完，
 * 结果按 stale 丢弃；真正的配额控制交给 `heldPrepareThrottle`。
 */
export const heldSessionCompactionCache = new HeldSummaryCache<PreparedSessionCompaction>({
  ttlMs: HELD_SUMMARY_TTL_MS,
  supersedeInFlight: 'detach',
  onFlightCancelled: ({ sessionId, reason }) => {
    // `invalidated` 是会话状态变化的常规副作用（每条新消息都可能触发），
    // 逐条告警会把真正的异常淹没，因此直接跳过。
    if (reason === 'invalidated') return;
    logGatewayWarn('held 压缩预生成被中断', { reason, sessionId });
  },
});
