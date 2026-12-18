/**
 * 「对话 / 团队」工作台模式切换的**唯一实现**。
 *
 * ## 为什么抽出来
 *
 * 这个切换此前只有一份实现在 `SidebarRailV2`（fusion 布局桌面 Rail 顶部），而它挂在
 * Rail 上，于是任何**不渲染 Rail** 的视图都没有入口：
 *
 * - fusion ≤640px（手机）：`FusionSidebar` 不渲染 Rail，抽屉里只有会话列表；
 * - classic 布局（`workbenchLayoutMode === 'classic'`）：用的是 `AppSidebar`，
 *   根本没有 Rail，顶部只有功能导航项。
 *
 * 「手机上没法切到团队」因此在两套布局里各有一份成因。把跳转口径收到这里之后，
 * 三处（Rail / fusion 抽屉 / classic 侧栏）共用同一份，不会各写一份而漂移。
 *
 * ## 三条口径，改之前先读
 *
 * 1. **点击当前模式 = 回欢迎页**：先 `triggerResetToWelcome(route)`（走 store 信号，
 *    由 ChatPage / TeamPageV2 各自的订阅消费）。已在 `/chat/xxx` 时还必须把地址收回
 *    `/chat`：路由参数仍是旧会话 id 时，随后点**同一个会话**不会触发切换 effect
 *    （`sessionId` 没变），页面就停在欢迎页不响应，只能刷新。
 * 2. **导航后的收尾交给调用方**：手机抽屉是模态的，不收起来就会继续盖住刚切到的
 *    页面；桌面常驻侧栏则不该被收起。差异交给 `onAfterNavigate`。
 * 3. **`aria-pressed` 只看路由前缀**：在 `/tasks`、`/workflows` 等第三态页面上两个
 *    都不该高亮，不要用「不是 team 就是 chat」的反向推断。
 */

import { useCallback, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { preloadRouteModuleByPath } from '../../../routes/preloadable-route-modules.js';

export type WorkbenchMode = 'chat' | 'team';

export interface UseWorkbenchModeSwitchOptions {
  /**
   * 跳转前的收尾（例如收起手机抽屉）。
   *
   * 在 `navigate` **之前**调用：先收起再切路由可以避免「新页面已渲染、抽屉还没收」
   * 那一帧的闪动。
   */
  readonly onAfterNavigate?: () => void;
}

export interface WorkbenchModeSwitch {
  readonly isChatRoute: boolean;
  readonly isTeamRoute: boolean;
  readonly goChat: () => void;
  readonly goTeam: () => void;
}

export function useWorkbenchModeSwitch(
  options: UseWorkbenchModeSwitchOptions = {},
): WorkbenchModeSwitch {
  const navigate = useNavigate();
  const location = useLocation();
  const triggerResetToWelcome = useUIStateStore((state) => state.triggerResetToWelcome);

  const isTeamRoute = location.pathname.startsWith('/team');
  const isChatRoute = location.pathname.startsWith('/chat');

  // 调用方几乎总是传内联箭头函数（每次渲染换身份）。它只做收尾、不参与跳转目标计算，
  // 放进依赖只会让两个回调每帧换身份、把消费方的 memo 全部拖垮，所以用 ref 读最新值。
  const afterNavigateRef = useRef(options.onAfterNavigate);
  afterNavigateRef.current = options.onAfterNavigate;

  const goChat = useCallback(() => {
    void preloadRouteModuleByPath('/chat');
    afterNavigateRef.current?.();
    if (isChatRoute) {
      triggerResetToWelcome('chat');
      // 去掉旧会话 id（见文件头第 1 条）。
      void navigate('/chat', { replace: true });
      return;
    }
    void navigate('/chat');
  }, [isChatRoute, navigate, triggerResetToWelcome]);

  const goTeam = useCallback(() => {
    void preloadRouteModuleByPath('/team');
    afterNavigateRef.current?.();
    if (isTeamRoute) {
      triggerResetToWelcome('team');
      return;
    }
    void navigate('/team');
  }, [isTeamRoute, navigate, triggerResetToWelcome]);

  return { isChatRoute, isTeamRoute, goChat, goTeam };
}
