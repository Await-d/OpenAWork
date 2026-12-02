import { describe, expect, it } from 'vitest';
import { mergeChatBackendUsageSnapshot, toChatBackendUsageSnapshot } from './stream-usage.js';

describe('stream usage snapshots', () => {
  it('preserves cache and reasoning details while merging same-round usage chunks', () => {
    const first = toChatBackendUsageSnapshot({
      type: 'usage',
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 130,
      reasoningTokens: 5,
      cacheReadTokens: 5,
      round: 1,
    });

    expect(
      mergeChatBackendUsageSnapshot(first, {
        type: 'usage',
        inputTokens: 100,
        outputTokens: 25,
        totalTokens: 135,
        round: 1,
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 135,
      peakTotalTokens: 135,
      reasoningTokens: 5,
      cacheReadTokens: 5,
      round: 1,
    });
  });

  it('keeps current-round details separate from the visible context peak', () => {
    const firstRound = toChatBackendUsageSnapshot({
      type: 'usage',
      inputTokens: 60_000,
      outputTokens: 2_000,
      totalTokens: 62_000,
      cacheReadTokens: 40_000,
      round: 1,
    });

    expect(
      mergeChatBackendUsageSnapshot(firstRound, {
        type: 'usage',
        inputTokens: 39_000,
        outputTokens: 2_000,
        totalTokens: 41_000,
        round: 2,
      }),
    ).toEqual({
      inputTokens: 39_000,
      outputTokens: 2_000,
      totalTokens: 41_000,
      peakTotalTokens: 62_000,
      round: 2,
    });
  });

  it('records the local arrival time when one is provided', () => {
    expect(
      toChatBackendUsageSnapshot(
        { type: 'usage', inputTokens: 10, outputTokens: 5, totalTokens: 15, round: 1 },
        1_700_000_000_000,
      ),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      peakTotalTokens: 15,
      receivedAt: 1_700_000_000_000,
      round: 1,
    });
  });

  it('omits the arrival time when none is provided (replay path)', () => {
    const snapshot = toChatBackendUsageSnapshot({
      type: 'usage',
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      round: 1,
    });

    expect('receivedAt' in snapshot).toBe(false);
  });

  it('advances the arrival time across rounds so the next round is not treated as reported', () => {
    const first = mergeChatBackendUsageSnapshot(
      null,
      { type: 'usage', inputTokens: 100, outputTokens: 20, totalTokens: 120, round: 1 },
      1_000,
    );
    const second = mergeChatBackendUsageSnapshot(
      first,
      { type: 'usage', inputTokens: 140, outputTokens: 30, totalTokens: 170, round: 2 },
      2_000,
    );

    expect(second.receivedAt).toBe(2_000);
    expect(second.peakTotalTokens).toBe(170);
  });

  it('does not advance the arrival time for a late report of an older round', () => {
    const current = mergeChatBackendUsageSnapshot(
      null,
      { type: 'usage', inputTokens: 140, outputTokens: 30, totalTokens: 170, round: 2 },
      2_000,
    );

    const merged = mergeChatBackendUsageSnapshot(
      current,
      { type: 'usage', inputTokens: 100, outputTokens: 20, totalTokens: 120, round: 1 },
      3_000,
    );

    // 旧轮上报被整条忽略：时刻也不能前进，否则当前轮会被误判成已上报。
    expect(merged).toBe(current);
    expect(merged.receivedAt).toBe(2_000);
  });
});
