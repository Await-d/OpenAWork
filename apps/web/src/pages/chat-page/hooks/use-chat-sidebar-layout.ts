/**
 * ChatPage 侧栏布局 hook（域 D 子集 · 最小独立单元）
 *
 * 聚合 sidebar 相关的所有状态、副作用与派生值：
 * - 持久化 sidebar 开关（来自 useUIStateStore，刷新后保持用户上次的开关状态）
 * - 视口断点监听（桌面以下切到 overlay 模式）
 * - 派生 overlay 模式标志与宽度
 *
 * 注意：这里不再做「挂载自愈」。开合是用户的显式持久化偏好，刷新 / 进路由
 * 时必须原样恢复；历史脏数据已由 persist 的 v8 migrate 一次性修复，
 * 运行时强制展开只会让「收起面板」在刷新后被静默撤销。
 *
 * @see docs/architecture/chat-page-split-plan.md 域 D
 */

import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';

export interface ChatSidebarLayout {
  /** sidebar 是否展开（来自 zustand 持久化 store） */
  leftSidebarOpen: boolean;
  /** 显式设置 sidebar 开关 */
  setLeftSidebarOpen: (open: boolean) => void;
  /** 切换 sidebar 开关 */
  toggleLeftSidebar: () => void;
  /** 当前视口是否处于「桌面以下」（≤1179px，即手机 + 平板） */
  isNarrowViewport: boolean;
  /** 窄屏下 sidebar 改为 overlay 模式（浮在内容区上） */
  shouldOverlaySidebar: boolean;
  /** sidebar 宽度（窄屏 overlay 下与宽屏行内布局下不同） */
  sidebarWidth: string;
}

export function useChatSidebarLayout(): ChatSidebarLayout {
  const leftSidebarOpen = useUIStateStore((s) => s.leftSidebarOpen);
  const setLeftSidebarOpen = useUIStateStore((s) => s.setLeftSidebarOpen);
  const toggleLeftSidebar = useUIStateStore((s) => s.toggleLeftSidebar);

  // 门槛与会话面板停靠（`MEDIA.desktop`）同源：1180 以下侧栏改为 overlay，浮在主对话区
  // 之上而不是占位。收敛前这里是 960，与 1180 之间留下 220px 空隙 —— 1024 横屏下
  // 侧栏吃掉 260px，会话面板再叠 520px overlay，对话区只剩 244px。
  const isNarrowViewport = useMediaQuery(MEDIA.belowDesktop);

  const shouldOverlaySidebar = isNarrowViewport;
  const sidebarWidth = shouldOverlaySidebar
    ? 'min(86vw, var(--sidebar-width, 260px))'
    : 'var(--sidebar-width, 260px)';

  return {
    leftSidebarOpen,
    setLeftSidebarOpen,
    toggleLeftSidebar,
    isNarrowViewport,
    shouldOverlaySidebar,
    sidebarWidth,
  };
}
