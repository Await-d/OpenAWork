// @vitest-environment jsdom
/**
 * 手机端会话侧栏抽屉的**层级**回归。
 *
 * ## 为什么需要这个文件
 *
 * 抽屉此前是 `zIndex: 40`，而 ChatPage 的移动端底部面板用的是 398（全屏遮罩）/
 * 400（sheet）/ 401（底部 tab 条）。`reviewPanelOpened` 又是**持久化**偏好——
 * 手机上点过任一底部 tab 之后它就是 true，于是那块 `position: fixed; inset: 0`
 * 的遮罩会把整个会话侧栏盖住：用户点标题栏的「展开会话侧栏」后界面毫无变化，
 * 点哪里都是「关闭侧面板」，看起来就是**无法切换会话**。
 *
 * jsdom 不做布局与层叠计算，既有单测（`FusionSidebarPanel.integration.test.tsx`
 * 的「紧凑视口下点选会话后收起抽屉」）只能断言 DOM 存在与 store 变化，对这条
 * 缺陷完全免疫。因此这里补两层：
 *
 * 1. **数值守卫**：直接读 `FusionMobileBottomPanel.css`，要求抽屉层级高于它
 *    里面的每一个 z-index。有人把底部面板抬高或把抽屉压回去都会红。
 * 2. **行为断言**：紧凑视口下点选会话行必须真的换掉路由（原有用例只断言了
 *    「抽屉收起」，没有断言「切过去了」）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import {
  prepareFusionSidebarMocks,
  renderFusionSidebar,
  resetFusionSidebarUiState,
} from './FusionSidebar.test-utils.js';

/**
 * jsdom 环境下 `import.meta.url` 不是 `file:` scheme（`fileURLToPath` 会直接抛
 * 「The URL must be of scheme file」），所以走 vitest 的工作目录锚点——与
 * `ChatPageSections.test.tsx` / `image-lightbox.test.tsx` 的既有写法一致。
 */
const MOBILE_BOTTOM_PANEL_CSS_PATH = path.resolve(
  process.cwd(),
  'src/pages/chat-page/panels/FusionMobileBottomPanel.css',
);

/** 抽出样式表里出现的全部 z-index 值（十进制整数，忽略负值）。 */
function readPositiveZIndexes(cssPath: string): number[] {
  const css = readFileSync(cssPath, 'utf8');
  return [...css.matchAll(/z-index:\s*(\d+)/g)].map((match) => Number(match[1]));
}

function installMatchMedia(width: number): () => void {
  const originalMatchMedia = window.matchMedia;

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const maxWidth = /max-width:\s*(\d+)px/.exec(query)?.[1];
      const matches = maxWidth ? width <= Number(maxWidth) : false;

      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });

  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  };
}

function openMobileDrawer(): HTMLElement {
  renderFusionSidebar('/chat/open-session');
  act(() => {
    useUIStateStore.getState().setLeftSidebarOpen(true);
  });
  return screen.getByRole('dialog', { name: '会话侧栏' });
}

beforeEach(() => {
  cleanup();
  prepareFusionSidebarMocks(true);
});

afterEach(() => {
  cleanup();
  resetFusionSidebarUiState(false);
});

describe('手机端会话侧栏抽屉的层级', () => {
  it('层级高于 ChatPage 移动端底部面板的每一层', () => {
    const restore = installMatchMedia(390);
    prepareFusionSidebarMocks(false);

    try {
      const dialog = openMobileDrawer();
      const drawerZIndex = Number(dialog.style.zIndex);
      const bottomPanelZIndexes = readPositiveZIndexes(MOBILE_BOTTOM_PANEL_CSS_PATH);

      // 样式表里一个都没读到 ⇒ 文件路径写错或注释被清空，此时断言会变成空转。
      expect(bottomPanelZIndexes.length).toBeGreaterThan(0);
      expect(Number.isNaN(drawerZIndex)).toBe(false);

      // 关键：`reviewPanelOpened` 为 true 时那块 `inset: 0` 的遮罩是 398，
      // 抽屉低于它就会被整块盖住（点汉堡「没反应」）。
      expect(drawerZIndex).toBeGreaterThan(Math.max(...bottomPanelZIndexes));
    } finally {
      restore();
    }
  });

  it('紧凑视口点选会话行会切换路由（不只是收起抽屉）', () => {
    const restore = installMatchMedia(390);
    prepareFusionSidebarMocks(false);

    try {
      openMobileDrawer();

      fireEvent.click(screen.getByRole('button', { name: 'Market roadmap' }));

      expect(screen.getByTestId('location-probe').textContent).toBe('/chat/market-session');
      expect(useUIStateStore.getState().leftSidebarOpen).toBe(false);
    } finally {
      restore();
    }
  });

  it('抽屉 portal 到 document.body，不留在 .fusion-sidebar 容器里', () => {
    const restore = installMatchMedia(390);
    prepareFusionSidebarMocks(false);

    try {
      const dialog = openMobileDrawer();

      // 紧凑视口下 .fusion-sidebar 是 width:0 + overflow:hidden，并且挂着
      // `layout-titlebar-slide-down` 的 transform 动画 —— `position: fixed` 抽屉若还在
      // 它内部，会被当成相对这个 0 宽容器定位并整块裁掉（表现为「点展开会话列表没反应」）。
      // 必须 portal 到 body，和 classic 的 AppSidebar 抽屉同层级。
      expect(dialog.closest('.fusion-sidebar')).toBeNull();
      expect(dialog.parentElement).toBe(document.body);
    } finally {
      restore();
    }
  });
});
