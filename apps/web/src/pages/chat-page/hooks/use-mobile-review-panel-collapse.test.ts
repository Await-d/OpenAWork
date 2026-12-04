// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useMobileReviewPanelCollapse } from './use-mobile-review-panel-collapse.js';

interface HarnessProps {
  readonly isMobileViewport: boolean;
  readonly setReviewPanelOpened: (open: boolean) => void;
}

function renderCollapse(initialIsMobileViewport: boolean) {
  const setReviewPanelOpened = vi.fn<(open: boolean) => void>();

  const view = renderHook((props: HarnessProps) => useMobileReviewPanelCollapse(props), {
    initialProps: { isMobileViewport: initialIsMobileViewport, setReviewPanelOpened },
  });

  return { setReviewPanelOpened, view };
}

afterEach(() => {
  cleanup();
});

describe('useMobileReviewPanelCollapse', () => {
  it('首帧即移动视口时收起一次', () => {
    const { setReviewPanelOpened } = renderCollapse(true);

    expect(setReviewPanelOpened).toHaveBeenCalledTimes(1);
    expect(setReviewPanelOpened).toHaveBeenCalledWith(false);
  });

  it('首帧是桌面视口时不碰偏好（桌面端要保留停靠常驻语义）', () => {
    const { setReviewPanelOpened } = renderCollapse(false);

    expect(setReviewPanelOpened).not.toHaveBeenCalled();
  });

  it('同一移动视口内的重渲染不会把用户手动展开的面板抢走', () => {
    const { setReviewPanelOpened, view } = renderCollapse(true);
    expect(setReviewPanelOpened).toHaveBeenCalledTimes(1);

    // 模拟用户点底部 tab 展开面板后父组件重渲染：isMobileViewport 未变。
    view.rerender({
      isMobileViewport: true,
      setReviewPanelOpened,
    });

    expect(setReviewPanelOpened).toHaveBeenCalledTimes(1);
  });

  it('从桌面缩到移动视口时收起一次', () => {
    const { setReviewPanelOpened, view } = renderCollapse(false);
    expect(setReviewPanelOpened).not.toHaveBeenCalled();

    view.rerender({ isMobileViewport: true, setReviewPanelOpened });

    expect(setReviewPanelOpened).toHaveBeenCalledTimes(1);
    expect(setReviewPanelOpened).toHaveBeenCalledWith(false);
  });

  it('再次跨越断点进入移动视口时仍会收起（面板语义回到「临时查看」）', () => {
    const { setReviewPanelOpened, view } = renderCollapse(true);
    expect(setReviewPanelOpened).toHaveBeenCalledTimes(1);

    view.rerender({ isMobileViewport: false, setReviewPanelOpened });
    // 离开移动视口只记录边界，不写偏好。
    expect(setReviewPanelOpened).toHaveBeenCalledTimes(1);

    view.rerender({ isMobileViewport: true, setReviewPanelOpened });
    expect(setReviewPanelOpened).toHaveBeenCalledTimes(2);
  });
});
