/**
 * 终端列表的同步门控（唯一裁决处）。
 *
 * `useSessionTerminals` 背后是一个**轮询接口**：首次水合 + 兜底 reconcile 会持续
 * 拉取 `GET /sessions/:id/terminals?limit=50`（每行还带 `outputTail` 预览）。但消费
 * 这些数据的 UI 只出现在少数面板里，绝大多数会话从头到尾都不会打开它们 —— 面板
 * 关闭时继续按 10~20s 一轮地拉 50 条终端行是纯空转：网关侧要读 SQLite + 同步
 * `JSON.stringify`（阻塞事件循环），客户端要 `JSON.parse` 并让整棵终端卡片子树
 * 重渲染。
 *
 * 因此「是否必须保持实时同步」收敛到这一处：只有面板**确实可见**时才允许首次水合
 * 与兜底轮询；面板隐藏期间完全靠 chat 流的事件（`terminal_started` /
 * `terminal_output` / `terminal_exited`）驱动本地状态 —— agent 执行命令时事件一定
 * 会到，所以顶栏 chip 的运行中计数、以及「后台任务」常驻胶囊看到的活跃数仍然实时。
 *
 * 面板打开的那一刻会立刻水合，因此「页面打开时已经在跑、之后又没有新事件」的终端
 * （典型：上次离开时留下的持久终端）在打开面板后仍会被对齐回来。
 */

import type { SidePanelActiveTab } from '../../../stores/ui/ui-state-helpers.js';

export interface TerminalsSyncVisibilityInput {
  /** 底部 / 侧停靠的终端面板是否展开（用户显式意图，优先级最高）。 */
  readonly terminalPanelOpened: boolean;
  readonly isFusionLayout: boolean;
  /** fusion 停靠侧栏的开关（`useUIStateStore.reviewPanelOpened`）。 */
  readonly reviewPanelOpened: boolean;
  /** 视口是否宽到能停靠侧栏（`useFusionDockedPanelViewport()`）。 */
  readonly canDockSidePanel: boolean;
  readonly isNarrowViewport: boolean;
  /** 放大态（`editorMode + editorFullScreen`）会隐藏整块会话工作台。 */
  readonly editorMode: boolean;
  readonly editorFullScreen: boolean;
  readonly hasSession: boolean;
  readonly sidePanelActiveTab: SidePanelActiveTab;
  /** classic 右栏开关与当前 tab。 */
  readonly rightOpen: boolean;
  readonly rightTab: string;
}

/**
 * classic 右栏里会渲染终端 / 后台任务数据的那两个 tab。
 * 其余 tab（概览 / 计划 / 工具 …）不消费 `sessionTerminals`。
 */
const CLASSIC_TERMINALS_TABS: readonly string[] = ['terminals', 'background'];

export function resolveTerminalsSyncEnabled(input: TerminalsSyncVisibilityInput): boolean {
  // 用户显式展开的终端面板：无论布局如何都要保持同步（含拖到左右停靠的场景）。
  if (input.terminalPanelOpened) return true;

  // 放大态下整块会话工作台被隐藏，右栏 / 停靠侧栏都不可见。
  if (input.editorMode && input.editorFullScreen) return false;

  if (input.isFusionLayout) {
    // 必须与 `useFusionChatLayout` 的 `showDockedSidePanel` 同口径：
    // 停靠侧栏不可见时 `sidePanelActiveTab` 只是一份持久化的「上次停在哪」，
    // 拿它单独判定会让「上次停在后台任务 tab」的会话永久空转。
    return (
      input.reviewPanelOpened &&
      input.canDockSidePanel &&
      !input.isNarrowViewport &&
      input.hasSession &&
      input.sidePanelActiveTab === 'background'
    );
  }

  return input.rightOpen && CLASSIC_TERMINALS_TABS.includes(input.rightTab);
}
