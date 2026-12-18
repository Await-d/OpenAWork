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
import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';

export interface LayoutFusionProps {
  readonly shared: LayoutSharedState;
  readonly theme: 'dark' | 'light';
  readonly onToggleTheme?: () => void;
}

export function LayoutFusion({ shared, theme, onToggleTheme }: LayoutFusionProps) {
  const fusionLayout = useFusionLayout({ shared, theme, onToggleTheme });
  const compactViewport = useMediaQuery(MEDIA.compactMobile);

  /**
   * team 路由 + 窄视口下 `hideGlobalSidebar` 会把整个 FusionSidebar 隐藏（team 页有自己
   * 的侧栏），但**紧凑视口（≤640）下 FusionSidebar 本身是 `width: 0` 且只渲染抽屉** ——
   * 不占任何宽度。隐藏它只会让标题栏那个 ☰ 变成死按钮：`leftSidebarOpen` 翻转了，却
   * 没有任何组件消费它（现场反馈：「融合模式下打不开抽屉切换」——在 /team 页点 ☰
   * 没反应，也就切不回 chat）。
   *
   * 所以紧凑视口下即使 `hideGlobalSidebar` 也照常渲染：Rail/Panel 分支在
   * `compactViewport` 时本来就不渲染（见 FusionSidebar 的 `{!compactViewport ? ...}`），
   * 出来的只有那个 width:0 的壳和抽屉。非紧凑（641–1179）仍然隐藏，那里 Rail 会真
   * 的占 64px。
   */
  const showGlobalSidebar = !fusionLayout.hideGlobalSidebar || compactViewport;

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
        {showGlobalSidebar ? <FusionSidebar {...fusionLayout.sidebarProps} /> : null}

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
