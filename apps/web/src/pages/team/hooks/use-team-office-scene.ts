/**
 * 团队页 3D 办公场景控制 hook。
 *
 * 3D 场景的相机 / 后处理参数由 `StudioSharedState` 在 office tab 与全屏浮层之间共享；
 * 「办公全屏」开关属于「按会话记忆」，由 TeamSessionViewStateControls
 * （useTeamSessionViewState + 本目录 context）持有，本 hook 不直接读写 localStorage。
 *
 * TeamPageV2 自己渲染 <TeamSessionViewStateProvider>，其组件体不在该 Provider 内
 * （React context 只向下流动），因此调用方需显式注入同一个 viewState 实例；能读到
 * context 的场景优先用 context，保证这两条路径始终只有一份来源。
 */

import { useCallback, useEffect, useState } from 'react';
import {
  createStudioSharedState,
  type StudioSharedState,
} from '../runtime/tabs/office/team-studio/shared-state.js';
import { useTeamSessionViewStateContextOptional } from './team-session-view-state-context.js';
import type { TeamSessionViewStateControls } from './use-team-session-view-state.js';

export interface TeamOfficeSceneControls {
  /** office tab 与全屏视图共享的相机 / 后处理参数状态。 */
  studioState: StudioSharedState;
  /** 办公全屏开关（按会话记忆）。 */
  showOfficeFullscreen: boolean;
  /** 退出办公全屏（ESC / 关闭按钮）。 */
  exitOfficeFullscreen: () => void;
}

export function useTeamOfficeScene(input?: {
  /** Provider 外调用（TeamPageV2 自身渲染 Provider）时注入同一 viewState 实例。 */
  readonly viewState?: TeamSessionViewStateControls;
}): TeamOfficeSceneControls {
  const contextViewState = useTeamSessionViewStateContextOptional();
  const viewState = contextViewState ?? input?.viewState;
  if (!viewState) {
    throw new Error(
      'useTeamOfficeScene 必须在 TeamSessionViewStateProvider 内使用，或显式传入 viewState',
    );
  }
  const { showOfficeFullscreen, setShowOfficeFullscreen } = viewState;
  const [studioState] = useState<StudioSharedState>(createStudioSharedState);

  const exitOfficeFullscreen = useCallback(() => {
    setShowOfficeFullscreen(false);
  }, [setShowOfficeFullscreen]);

  // 全屏打开时按 ESC：先关闭全屏内的协作指南抽屉，再退出全屏。
  // 监听挂在 document（冒泡阶段先于 window 上后台 office tab 实例的 ESC 处理器），
  // 必须 preventDefault / stopPropagation，否则退出全屏的同时后台实例还会「取消选中」。
  useEffect(() => {
    if (!showOfficeFullscreen) return undefined;
    const handleEsc = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const techDrawerOpen = Boolean(
        document.querySelector('.team-v2-fullscreen-shell .ts-tech-drawer'),
      );
      event.preventDefault();
      event.stopPropagation();
      if (techDrawerOpen) {
        const api = (window as unknown as { TeamStudio?: { closeTech?: () => void } }).TeamStudio;
        api?.closeTech?.();
        return;
      }
      setShowOfficeFullscreen(false);
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [showOfficeFullscreen, setShowOfficeFullscreen]);

  return { studioState, showOfficeFullscreen, exitOfficeFullscreen };
}
