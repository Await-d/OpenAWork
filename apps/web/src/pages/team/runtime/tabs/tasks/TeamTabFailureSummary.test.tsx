// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TeamTabFailureSummary } from './TeamTabFailureSummary.js';
import {
  TeamTasksEmptyBoardState,
  TeamTasksWorkbenchHeader,
  type TaskBoardStats,
} from './TeamTasksWorkbenchHeader.js';
import type { TeamTabFailureHandoffSnapshot } from '../../data/team-tab-failure.js';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import failureSummarySource from './TeamTabFailureSummary.tsx?raw';
import workbenchHeaderSource from './TeamTasksWorkbenchHeader.tsx?raw';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const FAILED_HANDOFF: TeamTabFailureHandoffSnapshot = {
  id: 'handoff-failed',
  state: 'failed',
  fromRoleLayer: 'reception',
  toRoleLayer: 'pm1',
  failureReason: 'planning-generation-failed: 生成超时；需要用户介入',
  recoverableFailure: true,
  retryCount: 1,
  updatedAt: 1_000,
  toSessionId: 'session-pm1',
};

const LONG_REASON_HANDOFF: TeamTabFailureHandoffSnapshot = {
  ...FAILED_HANDOFF,
  id: 'handoff-long',
  failureReason: `planning-generation-failed: ${'生成结果缺少必要字段，请检查规划层输出。'.repeat(8)}；需要用户介入`,
};

const SELECTED_TEAM: AgentTeamsSidebarTeam = {
  id: 'session-1',
  title: '测试会话',
  subtitle: 'PM1',
  status: 'running',
};

const EMPTY_STATS: TaskBoardStats = {
  todo: 0,
  doing: 0,
  review: 0,
  total: 0,
  done: 0,
  active: 0,
  progress: 0,
};

const ALLOWED_SPACING_PX = new Set([0, 4, 8, 12, 16, 20, 24, 32, 48]);

function collectOffScaleSpacing(source: string): string[] {
  const pattern = /^\s*(?:gap|padding(?:[A-Z]\w*)?|margin\w*):\s*(?:'([^']+)'|(\d+))/gm;
  const offenders: string[] = [];
  for (const match of source.matchAll(pattern)) {
    const rawValue = match[1] ?? match[2] ?? '';
    for (const digits of rawValue.matchAll(/\d+/g)) {
      if (!ALLOWED_SPACING_PX.has(Number(digits[0]))) {
        offenders.push(match[0].trim());
      }
    }
  }
  return offenders;
}

describe('TeamTabFailureSummary', () => {
  it('重试期间禁用按钮并展示重试中，成功后复位且不展示错误', async () => {
    let resolveRetry: (() => void) | undefined;
    const onRetryHandoff = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );

    render(<TeamTabFailureSummary handoffs={[FAILED_HANDOFF]} onRetryHandoff={onRetryHandoff} />);

    const retryButton = screen.getByRole('button', { name: '重试失败任务 handoff-failed' });
    expect(retryButton.className).toBe('team-v2-control team-v2-control--accent-soft');
    expect(retryButton.style.background).toBe('');
    expect(retryButton.hasAttribute('disabled')).toBe(false);

    fireEvent.click(retryButton);

    expect(onRetryHandoff).toHaveBeenCalledTimes(1);
    expect(retryButton.hasAttribute('disabled')).toBe(true);
    expect(retryButton.textContent).toBe('重试中…');
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      resolveRetry?.();
    });

    await waitFor(() => {
      expect(retryButton.hasAttribute('disabled')).toBe(false);
    });
    expect(retryButton.textContent).toBe('↻ 重试');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('重试失败时在卡片内展示错误、复位按钮，且不产生未处理 rejection', async () => {
    const onRetryHandoff = vi.fn(async () => {
      throw new Error('重试通道超时');
    });
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      render(<TeamTabFailureSummary handoffs={[FAILED_HANDOFF]} onRetryHandoff={onRetryHandoff} />);

      const retryButton = screen.getByRole('button', { name: '重试失败任务 handoff-failed' });
      fireEvent.click(retryButton);

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe('重试失败：重试通道超时');
      await waitFor(() => {
        expect(retryButton.hasAttribute('disabled')).toBe(false);
      });
      expect(retryButton.textContent).toBe('↻ 重试');

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('失败后再次重试成功会清除上一次的错误提示', async () => {
    const onRetryHandoff = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('网络断开'))
      .mockResolvedValueOnce(undefined);

    render(<TeamTabFailureSummary handoffs={[FAILED_HANDOFF]} onRetryHandoff={onRetryHandoff} />);

    const retryButton = screen.getByRole('button', { name: '重试失败任务 handoff-failed' });
    fireEvent.click(retryButton);
    expect((await screen.findByRole('alert')).textContent).toContain('网络断开');

    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(retryButton.hasAttribute('disabled')).toBe(false);
    });
    expect(onRetryHandoff).toHaveBeenCalledTimes(2);
  });

  it('长原因展开/收起走透明控件变体且保留 aria-expanded 语义', () => {
    render(<TeamTabFailureSummary handoffs={[LONG_REASON_HANDOFF]} />);

    const toggleButton = screen.getByRole('button', { name: '展开完整原因' });
    expect(toggleButton.className).toBe('team-v2-control team-v2-control--transparent');
    expect(toggleButton.style.background).toBe('');
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggleButton);
    expect(toggleButton.getAttribute('aria-expanded')).toBe('true');
    expect(toggleButton.textContent).toBe('收起完整原因');

    fireEvent.click(toggleButton);
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');
    expect(toggleButton.textContent).toBe('展开完整原因');
  });
});

describe('TeamTabFailureSummary · 源文件守卫', () => {
  it('按钮使用共享交互类且无内联 background，间距与字号落在标尺上', () => {
    expect(collectOffScaleSpacing(failureSummarySource)).toEqual([]);
    expect(failureSummarySource).not.toMatch(/fontSize:\s*\d+\.\d+/);
    expect(failureSummarySource).not.toMatch(/borderRadius:\s*(?:6|10)\b/);
    expect(failureSummarySource).toContain(
      'className="team-v2-control team-v2-control--transparent"',
    );
    expect(failureSummarySource).toContain(
      'className="team-v2-control team-v2-control--accent-soft"',
    );

    const buttonBlocks = failureSummarySource.match(/<button[\s\S]*?<\/button>/g) ?? [];
    expect(buttonBlocks.length).toBeGreaterThanOrEqual(2);
    for (const buttonBlock of buttonBlocks) {
      expect(buttonBlock).not.toMatch(/background\s*:/);
    }
    expect(failureSummarySource).not.toMatch(/wordBreak:\s*'keep-all'/);
  });
});

describe('TeamTasksWorkbenchHeader · 紧凑空态', () => {
  it('空看板头部使用可换行的 flex 结构和可换行描述，不再使用 keep-all', () => {
    render(
      <TeamTasksWorkbenchHeader
        selectedTeam={SELECTED_TEAM}
        statusSubtitle="PM1"
        canManageSessionEntries
        stats={EMPTY_STATS}
        filter="all"
        onFilterChange={vi.fn()}
      />,
    );

    const section = screen.getByRole('region', { name: '任务工作台摘要' });
    expect(section.style.paddingTop).toBe('8px');
    expect(section.style.paddingLeft).toBe('12px');
    expect(screen.getByText('任务编排面板')).toBeTruthy();
    expect(screen.getByText('当前会话还没有任务图。')).toBeTruthy();
    expect(screen.getByText('运行中')).toBeTruthy();
    expect(screen.getByText('PM1')).toBeTruthy();

    const title = screen.getByText('任务编排面板');
    const headingGroup = title.parentElement as HTMLElement;
    expect(headingGroup.style.display).toBe('flex');
    expect(headingGroup.style.flexWrap).toBe('wrap');
    expect(headingGroup.style.minWidth).toBe('0px');

    const topRow = headingGroup.parentElement as HTMLElement;
    expect(topRow.style.display).toBe('flex');
    expect(topRow.style.flexWrap).toBe('wrap');
    expect(topRow.style.alignItems).toBe('center');
    expect(topRow.style.gap).toBe('8px');

    const description = screen.getByText('当前会话还没有任务图。');
    expect(description.style.wordBreak).not.toBe('keep-all');
    expect(description.style.overflowWrap).toBe('anywhere');
    expect(description.style.fontSize).toBe('12px');

    const badgesGroup = screen.getByText('PM1').parentElement as HTMLElement;
    expect(badgesGroup.style.flexWrap).toBe('wrap');
    expect(badgesGroup.style.minWidth).toBe('0px');
    expect(badgesGroup.style.maxWidth).toBe('100%');
  });

  it('只读紧凑头部仍展示只读提示', () => {
    render(
      <TeamTasksWorkbenchHeader
        selectedTeam={SELECTED_TEAM}
        statusSubtitle={null}
        canManageSessionEntries={false}
        stats={EMPTY_STATS}
        filter="all"
        onFilterChange={vi.fn()}
      />,
    );

    expect(screen.getByText('只读')).toBeTruthy();
    expect(screen.getByText('当前工作区只读，无法新增或推进任务。')).toBeTruthy();
  });

  it('compact 空看板使用可换行文本，添加任务按钮走共享控件类且点击透传', () => {
    const onAddTask = vi.fn();
    const { container } = render(
      <TeamTasksEmptyBoardState canManageSessionEntries compact onAddTask={onAddTask} />,
    );

    const board = container.firstElementChild as HTMLElement;
    expect(board.style.display).toBe('flex');
    expect(board.style.flexWrap).toBe('wrap');
    expect(board.style.gap).toBe('8px');
    expect(board.style.paddingTop).toBe('8px');
    expect(board.style.paddingLeft).toBe('12px');

    const text = screen.getByText(/任务图还没建立/);
    expect(text.style.minWidth).toBe('0px');
    expect(text.style.overflowWrap).toBe('anywhere');

    const addButton = screen.getByRole('button', { name: '添加任务' });
    expect(addButton.className).toBe(
      'team-v2-control team-v2-control--accent-soft team-dashed-add-accent',
    );
    expect(addButton.style.background).toBe('');
    expect(addButton.style.borderStyle).toBe('solid');
    expect(addButton.style.borderWidth).toBe('1px');
    expect(addButton.style.minHeight).toBe('28px');

    fireEvent.click(addButton);
    expect(onAddTask).toHaveBeenCalledTimes(1);
  });

  it('非 compact 空看板按钮同样移除内联 background 并保持点击行为', () => {
    const onAddTask = vi.fn();
    render(
      <TeamTasksEmptyBoardState canManageSessionEntries compact={false} onAddTask={onAddTask} />,
    );

    const addButton = screen.getByRole('button', { name: '添加任务' });
    expect(addButton.className).toBe(
      'team-v2-control team-v2-control--accent-soft team-dashed-add-accent',
    );
    expect(addButton.style.background).toBe('');

    fireEvent.click(addButton);
    expect(onAddTask).toHaveBeenCalledTimes(1);
  });
});

describe('TeamTasksWorkbenchHeader · 源文件守卫', () => {
  it('无标尺外间距、半像素字号、keep-all 与标尺外圆角，按钮无内联 background', () => {
    expect(collectOffScaleSpacing(workbenchHeaderSource)).toEqual([]);
    expect(workbenchHeaderSource).not.toMatch(/fontSize:\s*\d+\.\d+/);
    expect(workbenchHeaderSource).not.toMatch(/borderRadius:\s*(?:6|10)\b/);
    expect(workbenchHeaderSource).not.toMatch(/wordBreak:\s*'keep-all'/);

    const buttonBlocks = workbenchHeaderSource.match(/<button[\s\S]*?<\/button>/g) ?? [];
    expect(buttonBlocks.length).toBeGreaterThanOrEqual(2);
    for (const buttonBlock of buttonBlocks) {
      if (!buttonBlock.includes('添加任务')) {
        continue;
      }
      expect(buttonBlock).toContain('team-v2-control team-v2-control--accent-soft');
      expect(buttonBlock).toContain('team-dashed-add-accent');
      expect(buttonBlock).not.toMatch(/background\s*:/);
    }
  });
});
