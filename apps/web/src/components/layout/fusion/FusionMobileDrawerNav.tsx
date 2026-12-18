/**
 * FusionMobileDrawerNav — 手机端会话抽屉顶部的「工作台模式 + 全局导航」区。
 *
 * ## 为什么需要它
 *
 * `FusionSidebar` 在紧凑视口（≤640px）下**不渲染 `SidebarRailV2`**（`FusionSidebar.tsx`
 * 的 `{!compactViewport ? <SidebarRailV2/> : null}`），而「对话 / 团队」模式切换与整排
 * 全局导航（个人派工 / 任务池 / 模型对比 / 数字同事 / 定时任务 / 技能 / 智能体）正是
 * 长在 Rail 顶部的。于是手机上：
 *
 * - 切不到 Team 视图（只剩 `/home` → 「团队编排」这一条埋在首页的路）；
 * - Rail 上的全局导航项全部不可达。
 *
 * 本组件把这两块补进抽屉顶部：模式切换复用共享 `WorkbenchModeSwitch`（跳转口径与
 * 桌面 Rail 同源），导航项复用 Rail 的同一份 `TOP_NAV_ITEMS` / `BOTTOM_NAV_ITEMS`。
 *
 * ## 两条口径
 *
 * 1. **任何导航都先收起抽屉**（`onAfterNavigate`）：抽屉是模态的，不收起就会继续
 *    盖住刚切到的页面，用户还得再点一次遮罩。
 * 2. **不放桌面端**：只在 `FusionSidebar` 的 `mobileDrawerOpen` 分支渲染，桌面由
 *    常驻 Rail 承担，Panel 里再放一份会出现两套入口。
 */

import { type CSSProperties } from 'react';
import { NavLink, useLocation } from 'react-router';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { BOTTOM_NAV_ITEMS, railIcon, TOP_NAV_ITEMS } from '../nav/RailIcon.js';
import type { NavItem } from '../nav/RailIcon.js';
import { preloadRouteModuleByPath } from '../../../routes/preloadable-route-modules.js';
import { WorkbenchModeSwitch } from '../shared/WorkbenchModeSwitch.js';

const NAV_SECTION_STYLE: CSSProperties = {
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  padding: '8px 10px 10px',
  borderBottom: '1px solid var(--border-subtle)',
};

const NAV_GRID_STYLE: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
  gap: 4,
};

const NAV_ITEM_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 4,
  minHeight: 56,
  padding: '6px 2px',
  borderRadius: 8,
  textDecoration: 'none',
  color: 'var(--fg-muted)',
  fontSize: 10.5,
  fontWeight: 550,
  lineHeight: 1.2,
  textAlign: 'center',
  transition: 'background 120ms ease, color 120ms ease',
};

export function FusionMobileDrawerNav() {
  const location = useLocation();
  const setLeftSidebarOpen = useUIStateStore((state) => state.setLeftSidebarOpen);

  // 抽屉是模态的：模式切换与导航项都要先收起再跳（见文件头口径 1）。
  const closeDrawer = () => {
    setLeftSidebarOpen(false);
  };

  return (
    <nav aria-label="工作台导航" style={NAV_SECTION_STYLE}>
      {/* Chat / Team 模式切换 —— 与桌面 Rail 顶部同一份口径 */}
      <WorkbenchModeSwitch variant="drawer" onAfterNavigate={closeDrawer} />

      <div style={NAV_GRID_STYLE}>
        {TOP_NAV_ITEMS.map((item) => (
          <DrawerNavLink
            key={item.to}
            item={item}
            active={location.pathname.startsWith(item.to)}
            onNavigate={closeDrawer}
          />
        ))}
        {BOTTOM_NAV_ITEMS.map((item) => (
          <DrawerNavLink
            key={item.to}
            item={item}
            active={location.pathname.startsWith(item.to)}
            onNavigate={closeDrawer}
          />
        ))}
      </div>
    </nav>
  );
}

function DrawerNavLink({
  item,
  active,
  onNavigate,
}: {
  readonly item: NavItem;
  readonly active: boolean;
  readonly onNavigate: (to: string) => void;
}) {
  return (
    <NavLink
      to={item.to}
      title={item.label}
      onPointerEnter={() => void preloadRouteModuleByPath(item.to)}
      onFocus={() => void preloadRouteModuleByPath(item.to)}
      onPointerDown={() => void preloadRouteModuleByPath(item.to)}
      onClick={() => onNavigate(item.to)}
      style={
        active
          ? { ...NAV_ITEM_STYLE, background: 'var(--accent-subtle)', color: 'var(--accent)' }
          : NAV_ITEM_STYLE
      }
    >
      <span className="nav-rail-icon">{railIcon(item.iconKey)}</span>
      <span>{item.label}</span>
    </NavLink>
  );
}
