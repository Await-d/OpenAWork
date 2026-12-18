// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ComposerStatsBar, CompactComposerStatsSummary } from './ComposerStatsBar.js';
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

  it('上下文项同时给出百分比与绝对用量，比例之外还能读到规模', () => {
    render(<ComposerStatsBar data={makeStats()} />);

    expect(screen.getByText('20%')).toBeTruthy();
    // 200,000 / 1,000,000 → 整数不带零尾，避免 `200.0K/1.0M` 白吃单行预算。
    expect(screen.getByText('· 200K/1M')).toBeTruthy();
  });

  it('大数保留一位有效小数，与图例精度对齐', () => {
    render(
      <ComposerStatsBar
        data={makeStats({ contextUsedTokens: 4_300_000, contextMaxTokens: 6_500_000 })}
      />,
    );

    expect(screen.getByText('· 4.3M/6.5M')).toBeTruthy();
  });

  it('已用量为 0 时不显示绝对用量，避免出现 `· 0/1M`', () => {
    render(<ComposerStatsBar data={makeStats({ contextUsedTokens: 0, totalInputTokens: 0 })} />);

    expect(screen.getByText('0%')).toBeTruthy();
    expect(screen.queryByText('· 0/1M')).toBeNull();
  });

  it('模型未配置上下文窗口时整组上下文读数都不渲染', () => {
    render(<ComposerStatsBar data={makeStats({ contextMaxTokens: 0 })} />);

    expect(screen.queryByText('20%')).toBeNull();
    expect(screen.queryByText('· 200K/1M')).toBeNull();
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

  it('详情面板把「用户回合」与助手轮数分开标注', () => {
    render(<ComposerStatsBar data={makeStats({ messageTurns: 15, serverTotalTurnCount: 16 })} />);

    fireEvent.click(screen.getByRole('button', { name: /详情/ }));
    const dialog = screen.getByRole('dialog');

    // 助手轮数走 group.summary，用户回合是独立一行（两者不是同一维度）。
    expect(within(dialog).getByText('15 轮')).toBeTruthy();
    expect(within(dialog).getByText('用户回合')).toBeTruthy();
    expect(within(dialog).getByText('16')).toBeTruthy();
  });

  it('没有服务端回合数时不渲染「用户回合」行', () => {
    render(<ComposerStatsBar data={makeStats({ serverTotalTurnCount: null })} />);

    fireEvent.click(screen.getByRole('button', { name: /详情/ }));

    expect(within(screen.getByRole('dialog')).queryByText('用户回合')).toBeNull();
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

describe('CompactComposerStatsSummary（统计栏关闭时的降级形态）', () => {
  it('上下文项只显百分比，但 tooltip 可补查绝对用量与窗口上限', () => {
    render(<CompactComposerStatsSummary data={makeStats()} />);

    expect(screen.getByText('20%')).toBeTruthy();
    expect(screen.getByTitle('估算上下文：200,000 / 1,000,000 (20%)')).toBeTruthy();
  });

  it('本轮已生成增量在 tooltip 里拆成两段，不让下界冒充精确值', () => {
    render(
      <CompactComposerStatsSummary
        data={makeStats({ contextInflightTokens: 5_000, contextIsEstimated: false })}
      />,
    );

    expect(
      screen.getByTitle('上下文：195,000 + 本轮已生成 5,000（估算） / 1,000,000 (20%)'),
    ).toBeTruthy();
  });

  it('耗时与轮数同样带 tooltip', () => {
    render(<CompactComposerStatsSummary data={makeStats({ totalDurationMs: 383_000 })} />);

    expect(screen.getByTitle('会话累计耗时：6m23s')).toBeTruthy();
  });

  it('模型未配 contextWindow 时不渲染上下文项', () => {
    render(<CompactComposerStatsSummary data={makeStats({ contextMaxTokens: 0 })} />);

    expect(screen.queryByText('上下文')).toBeNull();
    // 兜底回落到轮数，而不是渲染一块空白。
    expect(screen.getByTitle('助手回复轮数：1')).toBeTruthy();
  });
});
