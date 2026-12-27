import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SPLIT_MIN_CONTAINER_WIDTH } from '@openAwork/shared-ui';
import { ReviewPanelDiffFloatingBar } from './ReviewPanelDiffFloatingBar.js';

afterEach(cleanup);

function renderBar(
  overrides: Partial<React.ComponentProps<typeof ReviewPanelDiffFloatingBar>> = {},
) {
  const props: React.ComponentProps<typeof ReviewPanelDiffFloatingBar> = {
    activeChangeIndex: 0,
    busy: false,
    canAccept: true,
    canReject: true,
    changeCount: 2,
    degradedToUnified: false,
    diffViewMode: 'unified',
    onAccept: vi.fn(),
    onChangeViewMode: vi.fn(),
    onGoNext: vi.fn(),
    onGoPrev: vi.fn(),
    onReject: vi.fn(),
    pending: false,
    pendingDecision: null,
    splitAvailable: true,
    ...overrides,
  };
  render(<ReviewPanelDiffFloatingBar {...props} />);
  return props;
}

describe('ReviewPanelDiffFloatingBar', () => {
  it('显示当前第几处变更，到底时「下一处」禁用', () => {
    const props = renderBar({ activeChangeIndex: 1, changeCount: 2 });

    expect(screen.getByText('2/2')).toBeTruthy();
    const next = screen.getByRole('button', { name: '下一处变更' }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);

    const prev = screen.getByRole('button', { name: '上一处变更' }) as HTMLButtonElement;
    expect(prev.disabled).toBe(false);
    fireEvent.click(prev);
    expect(props.onGoPrev).toHaveBeenCalledTimes(1);
  });

  it('点「下一处」触发跳转', () => {
    const props = renderBar();

    fireEvent.click(screen.getByRole('button', { name: '下一处变更' }));

    expect(props.onGoNext).toHaveBeenCalledTimes(1);
  });

  it('保留 / 撤销作用于当前文件', () => {
    const props = renderBar();

    fireEvent.click(screen.getByRole('button', { name: '保留' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));

    expect(props.onAccept).toHaveBeenCalledTimes(1);
    expect(props.onReject).toHaveBeenCalledTimes(1);
  });

  it('已无可提交记录时对应按钮禁用', () => {
    renderBar({ canAccept: false, canReject: false });

    expect((screen.getByRole('button', { name: '保留' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '撤销' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('在途决定显示对应文案，且两个按钮都禁用', () => {
    renderBar({ pending: true, pendingDecision: 'accepted' });

    const accept = screen.getByRole('button', { name: '保留中…' }) as HTMLButtonElement;
    const reject = screen.getByRole('button', { name: '撤销' }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
  });

  it('左右对比下导航置灰并说明原因', () => {
    renderBar({ diffViewMode: 'split' });

    expect(screen.getByText('—')).toBeTruthy();
    const prev = screen.getByRole('button', { name: '上一处变更' }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    expect(prev.title).toContain('左右对比');
  });

  it('没有变更块时导航置灰并说明原因', () => {
    renderBar({ changeCount: 0 });

    expect(screen.getByText('—')).toBeTruthy();
    const next = screen.getByRole('button', { name: '下一处变更' }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    expect(next.title).toContain('没有可跳转');
  });

  it('面板不够宽时禁用「左右对比」，并给出宽度说明', () => {
    renderBar({ splitAvailable: false });

    fireEvent.click(screen.getByRole('button', { name: /对比布局/ }));

    const split = screen.getByRole('menuitemradio', { name: /左右对比/ }) as HTMLButtonElement;
    expect(split.disabled).toBe(true);
    expect(split.title).toContain(String(SPLIT_MIN_CONTAINER_WIDTH));
    expect(split.textContent).toContain('宽度不足');
  });

  it('拖窗后降级为上下时，布局入口说清「已临时按上下展示」', () => {
    renderBar({ degradedToUnified: true, diffViewMode: 'split', splitAvailable: false });

    const trigger = screen.getByRole('button', { name: /对比布局/ });
    expect(trigger.title).toContain('已临时按上下展示');
    // 用户的选择保留在文案里（否则会以为选择丢了）
    expect(trigger.textContent).toContain('左右对比');
  });

  it('选择布局会回调并关闭菜单', () => {
    const props = renderBar({ diffViewMode: 'split', splitAvailable: true });

    fireEvent.click(screen.getByRole('button', { name: /对比布局/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /上下对比/ }));

    expect(props.onChangeViewMode).toHaveBeenCalledWith('unified');
    expect(screen.queryByRole('menuitemradio', { name: /上下对比/ })).toBeNull();
  });

  it('按 Esc 关闭布局菜单', () => {
    renderBar();

    fireEvent.click(screen.getByRole('button', { name: /对比布局/ }));
    expect(screen.getByRole('menuitemradio', { name: /左右对比/ })).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('menuitemradio', { name: /左右对比/ })).toBeNull();
  });
});
