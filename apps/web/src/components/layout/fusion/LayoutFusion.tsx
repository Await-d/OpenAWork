/**
 * LayoutFusion — 融合布局壳。
 *
 * 仅在 workbenchLayoutMode === 'fusion' 时渲染。
 * 顶部：TitlebarTabStrip（纯标签页标题栏）
 * 左侧：FusionSidebar（Rail 64px + Panel 244px）
 * 内容：CachedRouteOutlet
 */

import { FusionSidebar } from './FusionSidebar.js';
import { TitlebarTabStrip } from './TitlebarTabStrip.js';
import { useFusionLayout } from './useFusionLayout.js';
import { CachedRouteOutlet } from '../../common/routing/CachedRouteOutlet.js';
import type { LayoutSharedState } from '../shared/useLayoutShared.js';

export interface LayoutFusionProps {
  readonly shared: LayoutSharedState;
  readonly theme: 'dark' | 'light';
  readonly onToggleTheme?: () => void;
}

export function LayoutFusion({ shared, theme, onToggleTheme }: LayoutFusionProps) {
  const fusionLayout = useFusionLayout({ shared, theme, onToggleTheme });

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100dvh',
        overflow: 'hidden',
        background: 'var(--bg-base)',
      }}
    >
      {/* 顶部标签页标题栏：用 <header> 作为 banner landmark（样式走 .layout-titlebar-fusion 类） */}
      <header key="fusion-titlebar" className="layout-titlebar-fusion">
        <TitlebarTabStrip {...fusionLayout.titlebarProps} />
      </header>

      <div
        key={fusionLayout.layoutModeKey}
        className="layout-switch-wrapper"
        style={{
          display: 'flex',
          flex: 1,
          overflow: 'hidden',
          position: 'relative',
        }}
      >
        {/*
          始终渲染 `FusionSidebar`（**不再**在 team 路由 + 窄视口下隐藏它）。

          team 页自己的侧栏已经移除（会话列表由全局侧栏承载）。窄视口下它与 chat 视图
          同口径：641–1179（小平板）Rail + Panel 常驻，≤640（手机档）走 compact 抽屉。
          此前这里把整个 FusionSidebar 隐藏，导致小平板（641–1179）既没有 Rail 也没有
          ☰ 抽屉 → 完全看不见会话列表。
        */}
        <FusionSidebar {...fusionLayout.sidebarProps} />

        <div
          style={{
            display: 'flex',
            flex: 1,
            minWidth: 0,
            flexDirection: 'column',
            overflow: 'hidden',
            padding: 0,
            gap: 0,
          }}
        >
          <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', minWidth: 0 }}>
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
    </div>
  );
}
