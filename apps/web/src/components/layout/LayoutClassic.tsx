/**
 * LayoutClassic — 经典布局壳。
 *
 * 仅在 workbenchLayoutMode === 'classic' 时渲染。
 * 左侧：AppSidebar
 * 内容：CachedRouteOutlet
 *
 * ## 响应式形态
 *
 * 侧栏有两种呈现模式（判据见 `app-sidebar/use-classic-sidebar-presentation.ts`）：
 *
 * - `inline`（≥1180）—— 静态 flex 项，占位挤压。**与引入呈现模式之前逐字一致。**
 * - `overlay`（≤1179）—— 浮层抽屉，脱离文档流 + 遮罩 + 点击外部关闭。
 *
 * 为什么必须区分：`AppSidebar` 的根 `<nav>` 是 `flexShrink: 0` + 内联宽度，
 * 在 375px 屏幕上展开成 260px 会占掉 69%，而本组件的根 `overflow: hidden`
 * 让页面**不产生横向滚动条** —— 内容被压扁而不是可滚动。浮层模式下侧栏
 * 不再参与 flex 布局，内容区宽度恒定。
 */

import { useEffect, useRef } from 'react';

import AppSidebar from './AppSidebar.js';
import { CachedRouteOutlet } from '../common/routing/CachedRouteOutlet.js';
import { useClassicSidebarPresentation } from './app-sidebar/use-classic-sidebar-presentation.js';
import type { LayoutSharedState } from './shared/useLayoutShared.js';

export interface LayoutClassicProps {
  readonly shared: LayoutSharedState;
  readonly theme: 'dark' | 'light';
  readonly onToggleTheme?: () => void;
}

export function LayoutClassic({ shared, theme, onToggleTheme }: LayoutClassicProps) {
  const {
    accessToken,
    gatewayUrl,
    clearAuth,
    navigate,
    hideGlobalSidebar,
    pendingPermissionIndicator,
    leftSidebarOpen,
    setLeftSidebarOpen,
  } = shared;

  const sidebarPresentation = useClassicSidebarPresentation();
  // 抽屉只在浮层模式下存在；inline 模式下 `leftSidebarOpen` 只决定 260 / 56 的宽度差。
  const drawerOpen = sidebarPresentation === 'overlay' && leftSidebarOpen && !hideGlobalSidebar;

  /**
   * 首次进入浮层模式时收起抽屉。
   *
   * `leftSidebarOpen` 是**持久化偏好**，默认 `true`。桌面语境下这是对的（侧栏常驻
   * 展开），但抽屉是瞬态浮层：375px 上用户打开应用会直接看到一个盖住内容的抽屉 +
   * 遮罩，必须先点一下才能看对话。
   *
   * 与 `useLayoutShared` 里「不要挂载期强制重置」并不冲突——那条针对的是**桌面
   * 常驻侧栏**（按掉会让用户找不回会话列表），抽屉的默认态本来就该是收起。
   * 同一理由也覆盖「桌面展开后把窗口缩到平板」：那一刻抽屉不该自动弹出。
   */
  const overlaySettledRef = useRef(false);
  useEffect(() => {
    if (overlaySettledRef.current || sidebarPresentation !== 'overlay') {
      return;
    }
    overlaySettledRef.current = true;
    setLeftSidebarOpen(false);
  }, [sidebarPresentation, setLeftSidebarOpen]);

  return (
    <div
      style={{
        display: 'flex',
        height: '100dvh',
        overflow: 'hidden',
        background: 'var(--bg-base)',
        // 浮层抽屉与遮罩都用 `position: fixed`，本身不需要定位上下文；
        // 但内容区的右面板在窄视口会退化成 `position: absolute`，它的
        // 定位上下文必须是这一层（见 ChatPage 的 classicPageRootStyle）。
        position: 'relative',
      }}
    >
      {!hideGlobalSidebar ? (
        <AppSidebar
          accessToken={accessToken}
          gatewayUrl={gatewayUrl}
          theme={theme}
          onToggleTheme={onToggleTheme}
          onLogout={() => {
            clearAuth();
            void navigate('/');
          }}
          pendingPermissionIndicator={pendingPermissionIndicator}
          presentation={sidebarPresentation}
          onRequestClose={() => setLeftSidebarOpen(false)}
        />
      ) : null}

      {/* 遮罩：移动端没有 Esc 键，点击遮罩是主要关闭通道。
          用 `role="presentation"` + onClick 而不是 button：它覆盖整屏，
          若做成可聚焦元素会污染 Tab 序列（关闭通道已有侧栏内的折叠按钮）。 */}
      {drawerOpen ? (
        <div
          className="classic-sidebar-backdrop"
          role="presentation"
          onClick={() => setLeftSidebarOpen(false)}
        />
      ) : null}

      <div
        style={{
          display: 'flex',
          flex: 1,
          minWidth: 0,
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', minWidth: 0 }}>
          {/* 用 <main> 作为主内容 landmark：axe 的 region 规则要求页面内容都在
              landmark 内，外壳此前全是 div，导致每个页面都被判「内容不在 landmark 内」。
              样式仍走 .outlet-content-wrap 类（无标签选择器依赖）。 */}
          <main
            className="outlet-content-wrap"
            style={{
              flex: 1,
              overflow: 'hidden',
              display: 'flex',
              minWidth: 0,
              position: 'relative',
            }}
          >
            <CachedRouteOutlet />
          </main>
        </div>
      </div>
    </div>
  );
}
