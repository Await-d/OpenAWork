// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ComposerStatsBar } from './ComposerStatsBar.js';
import type { ComposerStatsData } from './ComposerStatsBar.js';

// 项目未开启 vitest globals，testing-library 的自动清理不会生效，这里显式清理。
afterEach(() => {
  cleanup();
});

function makeStats(overrides: Partial<ComposerStatsData> = {}): ComposerStatsData {
  return {
    totalCostUsd: 0,
    currentRoundCostUsd: 0,
    totalInputTokens: 200_000,
    totalOutputTokens: 0,
    contextUsedTokens: 200_000,
    contextMaxTokens: 1_000_000,
    contextIsEstimated: true,
    messageTurns: 1,
    hiddenMessageCount: 0,
    serverTotalTurnCount: 1,
    compactionCount: 0,
    childSessionCount: 0,
    sessionTaskCount: 0,
    totalDurationMs: 0,
    streaming: false,
    ...overrides,
  };
}

describe('ComposerStatsBar', () => {
  it('上下文挡位变化后同步刷新百分比和 tooltip', () => {
    const { rerender } = render(<ComposerStatsBar data={makeStats()} />);

    expect(screen.getByTitle('估算上下文：200,000 / 1,000,000 (20%)')).toBeTruthy();
    expect(screen.getByText('20%')).toBeTruthy();

    rerender(<ComposerStatsBar data={makeStats({ contextMaxTokens: 400_000 })} />);

    expect(screen.getByTitle('估算上下文：200,000 / 400,000 (50%)')).toBeTruthy();
    expect(screen.queryByTitle('估算上下文：200,000 / 1,000,000 (20%)')).toBeNull();
  });

  it('按 token 构成渲染堆叠条分段，并用命中率替代原始缓存读数', () => {
    render(
      <ComposerStatsBar
        data={makeStats({
          totalInputTokens: 259_334,
          totalOutputTokens: 41_900,
          cacheReadTokens: 337_280,
          reasoningTokens: 15_976,
        })}
      />,
    );

    // 命中率 = 337,280 / (337,280 + 259,334) ≈ 57%
    expect(screen.getByText('57%')).toBeTruthy();
    expect(screen.getByText('259.3K')).toBeTruthy();
    expect(screen.getByText('41.9K')).toBeTruthy();
    // 堆叠条整体 tooltip 覆盖三段构成。
    expect(
      screen.getByTitle('Token 构成：缓存 337.3K · 未命中 259.3K · 输出 41.9K（共 638,514）'),
    ).toBeTruthy();
  });

  it('没有缓存读取时不渲染缓存图例，也不显示 0% 命中率', () => {
    render(<ComposerStatsBar data={makeStats()} />);

    expect(screen.queryByText('缓存')).toBeNull();
    expect(screen.queryByText('0%')).toBeNull();
  });

  it('点击「详情」展开面板，展示 Token 用量与会话统计两组', () => {
    render(
      <ComposerStatsBar
        data={makeStats({
          cacheReadTokens: 337_280,
          totalOutputTokens: 41_900,
          reasoningTokens: 15_976,
          totalDurationMs: 383_000,
          averageFirstTokenLatencyMs: 4_000,
          averageTokensPerSecond: 132,
        })}
      />,
    );

    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /详情/ }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeTruthy();
    // 面板内断言用 `within` 限定作用域：`132 tok/s` 在单行尾部指标里也有一份，
    // 全局查询会命中两个节点。
    expect(within(dialog).getByText('Token 用量')).toBeTruthy();
    expect(within(dialog).getByText('会话统计')).toBeTruthy();
    expect(within(dialog).getByText('6 分 23 秒')).toBeTruthy();
    expect(within(dialog).getByText('132 tok/s')).toBeTruthy();
  });

  it('Escape 关闭详情面板', () => {
    render(<ComposerStatsBar data={makeStats({ totalDurationMs: 1000 })} />);

    fireEvent.click(screen.getByRole('button', { name: /详情/ }));
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('会话未开始且非流式时不渲染统计栏', () => {
    const { container } = render(
      <ComposerStatsBar data={makeStats({ messageTurns: 0, totalInputTokens: 0 })} />,
    );

    expect(container.querySelector('.composer-stats-bar')).toBeNull();
  });
});
