/**
 * 分支抽屉与提交历史的用例。
 *
 * 两者都是**纯展示组件**（数据通过 props 进来，动作通过回调出去），所以用例只验证
 * 「给定数据与交互，渲染与回调是否如约」——不碰网关、不碰 hook。
 *
 * 刻意覆盖的边界：
 *  - 当前分支不可点（点了没意义，且会渲染成一个像坏了的按钮）
 *  - `ahead`/`behind` 缺字段时不渲染「已同步」（不知道 ≠ 0）
 *  - 有历史游标才显示翻页入口；到底了要明说
 *  - 新建分支名的三种明显笔误在原地被挡下（空 / `-` 开头 / 带空白）
 */

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { GitBranchListView, GitCommitEntryView } from '@openAwork/web-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BranchDrawer } from './BranchDrawer.js';
import { SourceControlHistory } from './SourceControlHistory.js';

const BRANCHES: GitBranchListView = {
  branches: [
    { commit: 'abc1234', current: true, name: 'main', upstream: 'origin/main' },
    {
      ahead: 2,
      behind: 1,
      commit: 'def5678',
      current: false,
      name: 'feat/x',
      upstream: 'origin/feat/x',
    },
    { commit: '999aaaa', current: false, name: 'local-only' },
    {
      commit: '888bbbb',
      current: false,
      name: 'stale',
      upstream: 'origin/stale',
      upstreamGone: true,
    },
  ],
  current: 'main',
  truncated: false,
};

const COMMITS: GitCommitEntryView[] = [
  {
    authorDate: '2026-12-03T10:00:00+08:00',
    authorEmail: 'dev@example.com',
    authorName: '张三',
    hash: 'aaa1111222233334444555566667777888899990',
    parents: ['bbb1111'],
    refs: ['HEAD -> main', 'origin/main'],
    shortHash: 'aaa1111',
    subject: 'feat: 接入分支与历史面板',
  },
  {
    authorDate: '2026-12-01T09:00:00+08:00',
    authorEmail: 'dev@example.com',
    authorName: 'Li Si',
    hash: 'bbb1111222233334444555566667777888899991',
    parents: [],
    refs: ['tag: v1.0.0'],
    shortHash: 'bbb1111',
    subject: 'chore: 初始化',
  },
];

function renderDrawer(overrides: Partial<Parameters<typeof BranchDrawer>[0]> = {}) {
  const props = {
    branches: BRANCHES,
    busy: false,
    loading: false,
    onClose: vi.fn(),
    onCreate: vi.fn(),
    onRefresh: vi.fn(),
    onSwitch: vi.fn(),
    open: true,
    ...overrides,
  };
  return { props, ...render(<BranchDrawer {...props} />) };
}

afterEach(() => {
  cleanup();
});

describe('BranchDrawer', () => {
  it('open=false 时不渲染任何内容', () => {
    renderDrawer({ open: false });
    expect(screen.queryByTestId('branch-drawer')).toBeNull();
  });

  it('列出全部分支，当前分支被标记为选中且不可再次切换', () => {
    const { props } = renderDrawer();
    expect(screen.getByText('main')).toBeTruthy();
    expect(screen.getByText('feat/x')).toBeTruthy();

    const current = screen.getAllByRole('option')[0]!;
    expect(current.getAttribute('aria-selected')).toBe('true');
    expect((current as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(current);
    expect(props.onSwitch).not.toHaveBeenCalled();
  });

  it('点非当前分支触发 onSwitch', () => {
    const { props } = renderDrawer();
    fireEvent.click(screen.getByText('feat/x'));
    expect(props.onSwitch).toHaveBeenCalledWith('feat/x');
  });

  it('上游已删除的分支显示「已删除」，而不是空白或「已同步」', () => {
    renderDrawer();
    expect(screen.getByText('origin/stale（已删除）')).toBeTruthy();
  });

  it('有 ahead/behind 时显示箭头计数，无上游时不显示任何上游文案', () => {
    renderDrawer();
    expect(screen.getByText('origin/feat/x ↑2 ↓1')).toBeTruthy();
    // local-only 没有 upstream：它那一行不应该出现任何含 origin 的文本。
    const localRow = screen.getByText('local-only').closest('button')!;
    expect(localRow.textContent).not.toContain('origin');
  });

  it('busy 时全部分支行禁用（避免连续两次切换）', () => {
    renderDrawer({ busy: true });
    for (const option of screen.getAllByRole('option')) {
      expect((option as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('分支数量超过阈值时出现筛选框，并可按名字过滤', () => {
    const many: GitBranchListView = {
      branches: Array.from({ length: 10 }, (_, index) => ({
        commit: `c${index}`,
        current: index === 0,
        name: `branch-${index}`,
      })),
      current: 'branch-0',
      truncated: false,
    };
    renderDrawer({ branches: many });
    const search = screen.getByLabelText('筛选分支');
    fireEvent.change(search, { target: { value: 'branch-7' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByText('branch-7')).toBeTruthy();
  });

  it('分支少时不渲染筛选框（避免噪声）', () => {
    renderDrawer();
    expect(screen.queryByLabelText('筛选分支')).toBeNull();
  });

  it.each([
    ['', '空名字'],
    ['-bad', '以 - 开头'],
    ['has space', '含空白'],
  ])('非法分支名 %s 时创建按钮禁用', (name) => {
    renderDrawer();
    fireEvent.change(screen.getByLabelText('新分支名'), { target: { value: name } });
    expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('名字合法时点创建回调被调用', () => {
    const { props } = renderDrawer();
    fireEvent.change(screen.getByLabelText('新分支名'), { target: { value: 'feat/new' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(props.onCreate).toHaveBeenCalledWith('feat/new');
  });

  it('输入法组合态下 Enter 只确认候选词，不创建分支', () => {
    const { props } = renderDrawer();
    const input = screen.getByLabelText('新分支名');
    fireEvent.change(input, { target: { value: 'feat/new' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('keyCode 229 的 Enter 同样不创建分支（Chromium 候选词确认）', () => {
    const { props } = renderDrawer();
    const input = screen.getByLabelText('新分支名');
    fireEvent.change(input, { target: { value: 'feat/new' } });
    fireEvent.keyDown(input, { key: 'Process', keyCode: 229 });
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('普通 Enter 仍创建分支', () => {
    const { props } = renderDrawer();
    const input = screen.getByLabelText('新分支名');
    fireEvent.change(input, { target: { value: 'feat/new' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onCreate).toHaveBeenCalledWith('feat/new');
  });

  it('与已有分支重名时不调用创建，并给出提示', () => {
    const { props } = renderDrawer();
    fireEvent.change(screen.getByLabelText('新分支名'), { target: { value: 'main' } });
    expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('同名分支已存在，换一个名字。')).toBeTruthy();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('读不到分支时给出空态而不是空白列表', () => {
    renderDrawer({ branches: null });
    expect(screen.getByText(/还没有任何分支/)).toBeTruthy();
  });
});

describe('SourceControlHistory', () => {
  function renderHistory(overrides: Partial<Parameters<typeof SourceControlHistory>[0]> = {}) {
    const props = {
      commits: COMMITS,
      hasMore: false,
      loading: false,
      onLoadMore: vi.fn(),
      ...overrides,
    };
    return { props, ...render(<SourceControlHistory {...props} />) };
  }

  it('渲染每条提交的 subject / 作者 / 短哈希', () => {
    renderHistory();
    expect(screen.getByText('feat: 接入分支与历史面板')).toBeTruthy();
    expect(screen.getByText('张三')).toBeTruthy();
    expect(screen.getByText('aaa1111')).toBeTruthy();
  });

  it('引用装饰被渲染；tag 前缀换成 #', () => {
    renderHistory();
    expect(screen.getByText('HEAD -> main')).toBeTruthy();
    expect(screen.getByText('#v1.0.0')).toBeTruthy();
  });

  it('没有更多历史时明说「已到最早的提交」', () => {
    renderHistory({ hasMore: false });
    expect(screen.getByText('已到最早的提交。')).toBeTruthy();
  });

  it('还有更多时渲染翻页入口，点击触发 onLoadMore（无 IntersectionObserver 时的降级路径）', () => {
    const { props } = renderHistory({ hasMore: true });
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    expect(props.onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('加载中时翻页入口禁用（避免重复翻页）', () => {
    renderHistory({ hasMore: true, loading: true });
    expect((screen.getByRole('button', { name: '正在加载…' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('空列表且未加载时提示「还没有提交」', () => {
    renderHistory({ commits: [] });
    expect(screen.getByText('还没有提交。')).toBeTruthy();
  });

  it('单文件历史时在顶部标出「只看」路径', () => {
    renderHistory({ filePath: 'src/a.ts' });
    expect(screen.getByText('只看：src/a.ts')).toBeTruthy();
  });

  it('传入 onSelectCommit 时提交行可点并回传该提交', () => {
    const onSelectCommit = vi.fn();
    render(
      <SourceControlHistory
        commits={COMMITS}
        hasMore={false}
        loading={false}
        onLoadMore={vi.fn()}
        onSelectCommit={onSelectCommit}
      />,
    );
    fireEvent.click(screen.getByText('chore: 初始化'));
    expect(onSelectCommit).toHaveBeenCalledWith(COMMITS[1]);
  });

  it('不传 onSelectCommit 时提交行是禁用的（避免点了没反应的假按钮）', () => {
    renderHistory();
    for (const button of screen.getAllByRole('button')) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });
});
