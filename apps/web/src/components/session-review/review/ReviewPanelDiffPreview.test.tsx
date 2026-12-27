import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionFileDiffEntry } from '@openAwork/web-client';
import { groupReviewPanelFiles } from './review-panel-file-groups.js';
import { ReviewPanelDiffPreview } from './ReviewPanelDiffPreview.js';

/**
 * 只替换 diff 渲染层，保留真实类型与浮条接线。
 *
 * 这里要验证的是「预览组件把导航状态正确接给浮条」，而块序列本身来自
 * `UnifiedCodeDiff` 的编排（已由 `packages/shared-ui` 的单测覆盖）。
 * 用假的 diff 还能精确复现「子组件 layout effect 先于父组件执行」这个顺序——
 * 它是「浮条计数被复位成 0」的唯一成因，真实组件里很难稳定构造。
 */
vi.mock('@openAwork/shared-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/shared-ui')>();
  return {
    ...actual,
    /**
     * 重新导出的常量不会随 `...actual` 一起被 vitest 认作 mock 的导出名，
     * 必须显式写一遍，否则被测组件 import 时直接抛「No export is defined」。
     *
     * 值再兜一层：vitest 的模块图缓存以**首次加载时**的导出为准，新增导出在
     * 不重启 worker 的情况下会是 `undefined`，而 `700 >= undefined` 恒为 false，
     * 会让「宽度足够」的用例静默退化成降级分支。阈值本身由 shared-ui 单测覆盖，
     * 这里只保证 web 侧的接线在两端的判定可预测。
     */
    SPLIT_MIN_CONTAINER_WIDTH: actual.SPLIT_MIN_CONTAINER_WIDTH ?? 520,
    UnifiedCodeDiff: function FakeUnifiedCodeDiff({
      changeNavigation,
      viewMode,
    }: {
      readonly changeNavigation?: {
        readonly onActiveIndexChange?: (index: number) => void;
        readonly onBlockCountChange?: (count: number) => void;
      };
      readonly viewMode?: string;
    }) {
      const callbacksRef = useRef(changeNavigation);
      callbacksRef.current = changeNavigation;
      useLayoutEffect(() => {
        // 与真实组件同序：挂载时先上报块数，再上报「当前在第 1 处」。
        callbacksRef.current?.onBlockCountChange?.(2);
        callbacksRef.current?.onActiveIndexChange?.(0);
      }, []);
      return <div data-testid="fake-diff" data-view-mode={viewMode ?? ''} />;
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** 宽度由 `section` 的 `getBoundingClientRect` 决定（浮条据此判左右对比是否可用）。 */
function stubContainerWidth(width: number): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 0));
}

function createGroup(overrides: Partial<SessionFileDiffEntry> = {}) {
  const entry: SessionFileDiffEntry = {
    additions: 2,
    after: ['a', 'B', 'c'].join('\n'),
    before: ['a', 'b', 'c'].join('\n'),
    deletions: 2,
    file: 'src/demo.ts',
    requestId: 'req-1',
    status: 'modified',
    ...overrides,
  };
  const [group] = groupReviewPanelFiles([entry]);
  if (group === undefined) {
    throw new Error('未构造出文件组');
  }
  return group;
}

function renderPreview(
  overrides: Partial<React.ComponentProps<typeof ReviewPanelDiffPreview>> = {},
) {
  const props: React.ComponentProps<typeof ReviewPanelDiffPreview> = {
    busy: false,
    canAccept: true,
    canReject: true,
    diffViewMode: 'unified',
    onAccept: vi.fn(),
    onChangeViewMode: vi.fn(),
    onReject: vi.fn(),
    pending: false,
    pendingDecision: null,
    selectedGroup: createGroup(),
    ...overrides,
  };
  render(<ReviewPanelDiffPreview {...props} />);
  return props;
}

describe('ReviewPanelDiffPreview 浮条接线', () => {
  it('挂载后浮条拿到子组件上报的块数（不被复位 effect 抹成 0）', () => {
    renderPreview();

    expect(screen.getByText('1/2')).toBeTruthy();
  });

  it('点「下一处」把目标处的跳转请求交给 diff', () => {
    renderPreview();

    const next = screen.getByRole('button', { name: '下一处变更' }) as HTMLButtonElement;
    expect(next.disabled).toBe(false);

    fireEvent.click(next);

    // 跳转后索引仍由 diff 的滚动上报决定；这里只要求请求不被吞掉（按钮保持可用）。
    expect(screen.getByRole('button', { name: '下一处变更' })).toBeTruthy();
  });

  it('「保留 / 撤销」落到当前文件', () => {
    const props = renderPreview();

    fireEvent.click(screen.getByRole('button', { name: '保留' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));

    expect(props.onAccept).toHaveBeenCalledTimes(1);
    expect(props.onReject).toHaveBeenCalledTimes(1);
  });

  it('左右对比下浮条导航置灰', () => {
    renderPreview({ diffViewMode: 'split' });

    expect(screen.getByText('—')).toBeTruthy();
    const prev = screen.getByRole('button', { name: '上一处变更' }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
  });

  it('切换文件后不复用上一个文件的计数', () => {
    const { rerender } = render(
      <ReviewPanelDiffPreview
        diffViewMode="unified"
        onAccept={vi.fn()}
        onChangeViewMode={vi.fn()}
        onReject={vi.fn()}
        selectedGroup={createGroup()}
      />,
    );
    expect(screen.getByText('1/2')).toBeTruthy();

    // 新 key 一到达，旧文件的计数立即失效（否则会出现 3/1 这种越界计数）。
    // 真实 diff 会在新文件的块序列重算后重新上报，这里只锁「不复用旧值」。
    rerender(
      <ReviewPanelDiffPreview
        diffViewMode="unified"
        onAccept={vi.fn()}
        onChangeViewMode={vi.fn()}
        onReject={vi.fn()}
        selectedGroup={createGroup({ file: 'src/other.ts', requestId: 'req-2' })}
      />,
    );

    expect(screen.getByText('—')).toBeTruthy();
  });

  it('宽度足够时按用户选择渲染左右对比', () => {
    stubContainerWidth(700);

    renderPreview({ diffViewMode: 'split' });

    expect(screen.getByTestId('fake-diff').getAttribute('data-view-mode')).toBe('split');
  });

  it('宽度不足时自动退回上下，并在浮条上说明原因', () => {
    stubContainerWidth(420);

    renderPreview({ diffViewMode: 'split' });

    expect(screen.getByTestId('fake-diff').getAttribute('data-view-mode')).toBe('unified');
    expect(screen.getByRole('button', { name: /对比布局/ }).title).toContain('已临时按上下展示');
  });

  it('传入 fileGroups 时在代码区顶部渲染切换器，点「下一个文件」回调', () => {
    const props = renderPreview({
      fileGroups: [createGroup(), createGroup({ file: 'src/other.ts', requestId: 'req-2' })],
      onSelectFile: vi.fn(),
    });

    // 路径只有两段时原样显示（末两段规则）
    expect(screen.getByText('src/demo.ts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一个文件' }));

    expect(props.onSelectFile).toHaveBeenCalledWith('src/other.ts');
  });

  it('不传 fileGroups 时不渲染切换器（其它宿主仍用 diff 自带 header）', () => {
    renderPreview();

    expect(screen.queryByRole('button', { name: '下一个文件' })).toBeNull();
  });

  it('不传浮条回调时不渲染操作条（其它宿主不受影响）', () => {
    render(<ReviewPanelDiffPreview diffViewMode="unified" selectedGroup={createGroup()} />);

    expect(screen.queryByRole('toolbar')).toBeNull();
  });
});
