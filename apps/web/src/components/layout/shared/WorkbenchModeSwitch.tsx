/**
 * WorkbenchModeSwitch — 「对话 / 团队」模式切换的**唯一 UI**。
 *
 * ## 三种形态与各自的落点
 *
 * | variant | 落点 | 说明 |
 * | --- | --- | --- |
 * | `rail` | `SidebarRailV2` 顶部（fusion 桌面 64px Rail） | 纵向两枚图标按钮，纯图标 + title |
 * | `drawer` | fusion 手机抽屉顶部（`FusionMobileDrawerNav`） | 横向分段控件，带文字标签 |
 * | `panel` | classic 侧栏顶部（`AppSidebar`） | 展开时横向带文字，折叠（56px）时纵向纯图标 |
 *
 * 三者共用 `useWorkbenchModeSwitch` 的跳转口径，只差外观与排布 —— 任何一处自己算
 * `navigate` / `triggerResetToWelcome` 都会重新长出「点了停在欢迎页不动」那类缺陷。
 *
 * ## 为什么 aria-pressed 由 hook 给
 *
 * 判据是 `isChatRoute` / `isTeamRoute`（路由前缀），不是「不是 team 就是 chat」。
 * 在 `/tasks`、`/settings` 等第三态页面上，两个按钮都**不该**高亮。
 */

import type { CSSProperties } from 'react';
import { useWorkbenchModeSwitch } from './use-workbench-mode-switch.js';

export type WorkbenchModeSwitchVariant = 'rail' | 'drawer' | 'panel' | 'titlebar';

export interface WorkbenchModeSwitchProps {
  readonly variant: WorkbenchModeSwitchVariant;
  /**
   * classic 侧栏在折叠态（56px 图标 rail）下要换成纵向纯图标排布。
   *
   * `rail` / `drawer` 两个形态不消费它（它们本身就按各自断点定好了排布）。
   */
  readonly collapsed?: boolean;
  /** 跳转前的收尾（收起手机抽屉等）。语义见 `useWorkbenchModeSwitch`。 */
  readonly onAfterNavigate?: () => void;
}

const GROUP_BASE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 2,
};

function chatIcon(size: number) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M21 15a4 4 0 0 1-4 4H7l-4 4V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z" />
    </svg>
  );
}

function teamIcon(size: number) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

/**
 * 各形态的按钮尺寸。
 *
 * `rail`：36×36（与 `SidebarRailV2` 其它图标按钮同一网格）。
 * `drawer`：撑满一半宽度、38px 高（手机触摸目标）。
 * `panel` 折叠：36×36；展开：整行 34px（对齐 `navItemStyle` 的 `--nav-item-min-height`）。
 */
function buttonStyle(
  variant: WorkbenchModeSwitchVariant,
  collapsed: boolean,
  active: boolean,
): CSSProperties {
  const base: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: 'none',
    background: 'transparent',
    color: 'var(--fg-muted)',
    cursor: 'pointer',
    fontWeight: 650,
    lineHeight: 1,
    transition: 'background 120ms ease, color 120ms ease',
  };

  const activePatch: CSSProperties = active
    ? { background: 'var(--accent-subtle)', color: 'var(--accent)' }
    : {};

  switch (variant) {
    case 'rail':
      return {
        ...base,
        ...activePatch,
        width: 36,
        height: 36,
        borderRadius: 8,
        flexShrink: 0,
      };
    case 'drawer':
      return {
        ...base,
        ...activePatch,
        flex: 1,
        minHeight: 38,
        gap: 6,
        padding: '0 10px',
        borderRadius: 6,
        fontSize: 12.5,
      };
    case 'titlebar':
      return {
        ...base,
        ...activePatch,
        height: 28,
        gap: 5,
        padding: '0 9px',
        borderRadius: 6,
        fontSize: 12,
        flexShrink: 0,
      };
    case 'panel':
      if (collapsed) {
        return {
          ...base,
          ...activePatch,
          width: 36,
          height: 36,
          borderRadius: 8,
          flexShrink: 0,
        };
      }
      return {
        ...base,
        ...activePatch,
        flex: 1,
        minHeight: 30,
        gap: 6,
        padding: '0 8px',
        borderRadius: 7,
        fontSize: 12,
      };
  }
}

export function WorkbenchModeSwitch({
  variant,
  collapsed = false,
  onAfterNavigate,
}: WorkbenchModeSwitchProps) {
  const { isChatRoute, isTeamRoute, goChat, goTeam } = useWorkbenchModeSwitch({ onAfterNavigate });

  const iconOnly = variant === 'rail' || (variant === 'panel' && collapsed);
  const iconSize = variant === 'rail' ? 18 : 15;
  const segmented =
    variant === 'drawer' || variant === 'titlebar' || (variant === 'panel' && !collapsed);

  const groupStyle: CSSProperties = segmented
    ? {
        ...GROUP_BASE,
        // 只有 drawer 需要撑满抽屉宽度；titlebar 在标题栏里只占自己的宽度。
        ...(variant === 'drawer' ? { width: '100%' } : {}),
        padding: 2,
        borderRadius: 8,
        border: '1px solid var(--border-subtle)',
        background: 'var(--bg-raised)',
        flexShrink: 0,
      }
    : {
        ...GROUP_BASE,
        flexDirection: 'column',
        gap: 4,
        flexShrink: 0,
      };

  return (
    <div role="group" aria-label="工作台模式" style={groupStyle}>
      <button
        type="button"
        aria-pressed={isChatRoute}
        aria-label="对话"
        title="切换到单会话 Chat 工作台"
        onClick={goChat}
        style={buttonStyle(variant, collapsed, isChatRoute)}
      >
        {chatIcon(iconSize)}
        {iconOnly ? null : <span>对话</span>}
      </button>
      <button
        type="button"
        aria-pressed={isTeamRoute}
        aria-label="团队"
        title="切换到团队协作工作台"
        onClick={goTeam}
        style={buttonStyle(variant, collapsed, isTeamRoute)}
      >
        {teamIcon(iconSize)}
        {iconOnly ? null : <span>团队</span>}
      </button>
    </div>
  );
}
