/**
 * 自动压缩成功后的冷却窗口（`isWithinAutoCompactionCooldown`）。
 *
 * 这条规则的目的是打断「压完两轮又压」的循环：压缩把上下文降到目标水位之后，
 * 只要接下来几轮继续读文件 / 跑工具，很容易再次越过阈值，而上一份摘要其实
 * 还完全有效。没有冷却时，每一轮越过阈值都会重发一次完整历史的压缩请求。
 *
 * 四个必须钉住的行为：
 * 1. 从没成功压缩过 → 不冷却（否则新会话永远压不了）；
 * 2. 刚压过且压力不高 → 冷却；
 * 3. 压力顶到 90% → **放弃冷却**（冷却不能把会话拖到溢出）；
 * 4. 时间倒流（系统时钟回拨）→ 不冷却（"刚压过"的结论不可信）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// orchestrator 的顶层 import 会拉起网关的会话 / DB 模块；被测函数本身是纯函数，
// 这里只把「会碰 DB 的那一层」挡掉（与 automatic-compaction-orchestrator.test.ts 同口径）。
const mocks = vi.hoisted(() => ({
  executeSessionCompaction: vi.fn(),
  prepareSessionCompaction: vi.fn(),
  buildPreparedSessionCompactionSignature: vi.fn(),
  isAutoCompactCircuitBreakerTripped: vi.fn(() => false),
  readNextAutoCompactionAt: vi.fn(() => undefined),
  heldSessionCompactionCache: { prepare: vi.fn(), get: vi.fn(), invalidate: vi.fn() },
  listSessionMessagesV2: vi.fn(() => []),
  publishSessionRunEvent: vi.fn(),
  trySessionMemoryCompaction: vi.fn(),
  reactiveCompactByTokenGap: vi.fn(),
  aggressiveTruncateToolOutputs: vi.fn(),
  parseContextLimitError: vi.fn(),
  resolveEffectiveContextWindow: vi.fn(),
  recordDiscoveredContextWindow: vi.fn(),
  persistCompactionProjection: vi.fn(),
  syncCompactionFailureNotification: vi.fn(),
  clearCompactionFailureNotification: vi.fn(),
  sqliteGet: vi.fn(),
  hasPendingSessionInteraction: vi.fn(() => false),
  getCompactionProviderConfig: vi.fn(),
  getFastProviderConfig: vi.fn(),
  resolveCompactionRoute: vi.fn(),
}));

vi.mock('../../session/session-compaction.js', () => ({
  executeSessionCompaction: mocks.executeSessionCompaction,
  prepareSessionCompaction: mocks.prepareSessionCompaction,
  buildPreparedSessionCompactionSignature: mocks.buildPreparedSessionCompactionSignature,
  isAutoCompactCircuitBreakerTripped: mocks.isAutoCompactCircuitBreakerTripped,
  readNextAutoCompactionAt: mocks.readNextAutoCompactionAt,
}));
vi.mock('../../compaction/held-session-compaction-cache.js', () => ({
  heldSessionCompactionCache: mocks.heldSessionCompactionCache,
}));
vi.mock('../../message/message-v2-adapter.js', () => ({
  listSessionMessagesV2: mocks.listSessionMessagesV2,
}));
vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: mocks.publishSessionRunEvent,
}));
vi.mock('../../compaction/session-memory-compact.js', () => ({
  trySessionMemoryCompaction: mocks.trySessionMemoryCompaction,
}));
vi.mock('../../compaction/reactive-compact.js', () => ({
  reactiveCompactByTokenGap: mocks.reactiveCompactByTokenGap,
  REACTIVE_COMPACT_SYNTHETIC_ID_PREFIX: 'reactive-compact-marker-',
  isReactiveCompactSyntheticId: (id: string) => id.startsWith('reactive-compact-marker-'),
}));
vi.mock('../../compaction/context-window-resolver.js', () => ({
  AGGRESSIVE_TRUNCATION_CONFIG: {
    targetTokenRatio: 0.5,
    charsPerToken: 4,
    minOutputSizeToTruncate: 500,
    maxTruncateAttempts: 20,
  },
  aggressiveTruncateToolOutputs: mocks.aggressiveTruncateToolOutputs,
  parseContextLimitError: mocks.parseContextLimitError,
  resolveEffectiveContextWindow: mocks.resolveEffectiveContextWindow,
  recordDiscoveredContextWindow: mocks.recordDiscoveredContextWindow,
}));
vi.mock('../../compaction/compaction-projection.js', () => ({
  persistCompactionProjection: mocks.persistCompactionProjection,
}));
vi.mock('../../session/compaction-failure-notification.js', () => ({
  syncCompactionFailureNotification: mocks.syncCompactionFailureNotification,
  clearCompactionFailureNotification: mocks.clearCompactionFailureNotification,
}));
vi.mock('../../infra/db.js', () => ({ sqliteGet: mocks.sqliteGet }));
vi.mock('../../session/session-runtime-state.js', () => ({
  hasPendingSessionInteraction: mocks.hasPendingSessionInteraction,
}));
vi.mock('../../provider/provider-config.js', () => ({
  getCompactionProviderConfig: mocks.getCompactionProviderConfig,
  getFastProviderConfig: mocks.getFastProviderConfig,
}));
vi.mock('../../provider/model-router.js', () => ({
  resolveCompactionRoute: mocks.resolveCompactionRoute,
}));

import {
  AUTO_COMPACTION_COOLDOWN_MS,
  isWithinAutoCompactionCooldown,
} from '../../compaction/automatic-compaction-orchestrator.js';

const NOW = 1_700_000_000_000;
const CONTEXT_WINDOW = 100_000;

/** 构造会话 metadata：`lastCompactionAt` 缺省表示「从没成功压缩过」。 */
function metadataWith(lastCompactionAt?: number): string {
  return JSON.stringify(lastCompactionAt === undefined ? {} : { lastCompactionAt });
}

/** 按窗口比例构造 usage。 */
function usageAtPressure(pressure: number) {
  return { inputTokens: Math.round(CONTEXT_WINDOW * pressure) };
}

function isWithin(input: {
  lastCompactionAt?: number;
  pressure: number;
  contextWindow?: number;
}): boolean {
  return isWithinAutoCompactionCooldown({
    metadataJson: metadataWith(input.lastCompactionAt),
    usage: usageAtPressure(input.pressure),
    contextWindow: input.contextWindow ?? CONTEXT_WINDOW,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

describe('isWithinAutoCompactionCooldown', () => {
  it('does not cool down a session that never compacted successfully', () => {
    // 没有 `lastCompactionAt` = 从没成功过。冷却在这里会让新会话永远压不了。
    expect(isWithin({ pressure: 0.86 })).toBe(false);
  });

  it('cools down right after a successful compaction below the bypass pressure', () => {
    expect(isWithin({ lastCompactionAt: NOW - 60_000, pressure: 0.86 })).toBe(true);
  });

  it('cools down on the first millisecond and stops exactly at the window end', () => {
    expect(isWithin({ lastCompactionAt: NOW, pressure: 0.86 })).toBe(true);
    expect(
      isWithin({ lastCompactionAt: NOW - AUTO_COMPACTION_COOLDOWN_MS + 1, pressure: 0.86 }),
    ).toBe(true);
    // 边界是左闭右开：正好到期就放行，否则冷却期永远多出 1ms。
    expect(isWithin({ lastCompactionAt: NOW - AUTO_COMPACTION_COOLDOWN_MS, pressure: 0.86 })).toBe(
      false,
    );
  });

  it('bypasses the cooldown once pressure reaches the hard threshold', () => {
    // 90% 是设计上的分界：冷却不能把会话拖到溢出。
    expect(isWithin({ lastCompactionAt: NOW - 1_000, pressure: 0.89 })).toBe(true);
    expect(isWithin({ lastCompactionAt: NOW - 1_000, pressure: 0.9 })).toBe(false);
    expect(isWithin({ lastCompactionAt: NOW - 1_000, pressure: 0.97 })).toBe(false);
  });

  it('does not cool down when the clock went backwards', () => {
    // 系统时间回拨：`elapsed` 为负，"刚压过"的结论不可信。放行比误挡安全 ——
    // 误挡会让上下文在冷却期里持续上涨，误放只是多压一次。
    expect(isWithin({ lastCompactionAt: NOW + 60_000, pressure: 0.86 })).toBe(false);
  });

  it('does not cool down when the context window is unknown', () => {
    // 窗口为 0 时压力算不出来，此时任何"冷却"判断都是猜的。
    expect(isWithin({ lastCompactionAt: NOW - 1_000, pressure: 0.86, contextWindow: 0 })).toBe(
      false,
    );
  });

  it('ignores a malformed lastCompactionAt', () => {
    const malformed = [
      { lastCompactionAt: 'yesterday' },
      { lastCompactionAt: null },
      { lastCompactionAt: 0 },
      { lastCompactionAt: -1 },
      { lastCompactionAt: Number.NaN },
    ];
    for (const metadata of malformed) {
      expect(
        isWithinAutoCompactionCooldown({
          metadataJson: JSON.stringify(metadata),
          usage: usageAtPressure(0.86),
          contextWindow: CONTEXT_WINDOW,
        }),
      ).toBe(false);
    }
    // 非 JSON 的 metadata 也不能抛：编排层传进来的是库里读出的原始字符串。
    expect(
      isWithinAutoCompactionCooldown({
        metadataJson: 'not json',
        usage: usageAtPressure(0.86),
        contextWindow: CONTEXT_WINDOW,
      }),
    ).toBe(false);
  });
});
