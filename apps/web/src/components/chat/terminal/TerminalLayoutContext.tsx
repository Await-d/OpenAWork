/**
 * TerminalLayoutContext — 分屏树的共享上下文（T-10 递归渲染器）。
 *
 * 为什么需要它：`TerminalSplitView` 是递归结构，深度不固定；「面板级环境」
 * （网关地址 / 会话 / token / 写失败上报）与「面板级动作」若靠 props 传递，
 * 每一层节点都要原样转发一遍。更重要的是 `activePaneId` 是**瞬态焦点态**
 * （D4：不持久化），它不属于任何一棵子树，只能由面板层持有。
 *
 * React 19 写法：`<TerminalLayoutContext value={...}>` —— 不再使用 `.Provider`。
 */

import { createContext, useContext } from 'react';
import type {
  SessionTerminalView,
  ShellProfileOption,
} from '../../conversation-runtime/terminals/terminals-api.js';
import type { TerminalDropTarget, TerminalLayout, TerminalSplitDirection } from './layout/types.js';

/**
 * T-12 拖拽的**瞬态预览**（不持久化）。
 *
 * 为什么放在面板级 context 而不是 tab 条本地：落点预览（pane 合并高亮 / 半边插入条）
 * 要渲染在**别的 pane** 上，只有面板级的单一状态源能让所有 pane 看到同一个当前落点。
 */
export interface TerminalTabDragState {
  /** 正在被拖拽的终端。 */
  terminalId: string;
  /** 拖出源组；用于预览排除（「拖走最后一终端」已放开为源组折叠，拒绝只剩 pane 上限）。 */
  sourcePaneId: string;
  /** 由 `resolveDropTarget` 解析出的落点。 */
  target: TerminalDropTarget;
  /**
   * `tab-strip` 落点所属 pane：纯函数层的 tab-strip 只带 index（它看不到 tab 几何），
   * 因此目标组由 DOM 侧补上，预览与提交都用它。
   */
  tabStripPaneId: string | null;
  /** 命中但被拒绝（pane 上限一类）：显示禁止光标、不渲染预览、drop 不落盘。 */
  rejected: boolean;
}

/**
 * 内容区右键菜单「重命名」的一次性请求（瞬态，不持久化）。
 *
 * 为什么放在面板级 context：请求的**发起方**是终端内容子树（右键菜单在
 * `InteractiveTerminalView` 里渲染与点击），而行内输入框的状态归 tab 条所在的 pane。
 * 与 `activePaneId` / `tabDrag` 同理，这种跨子树的一次性意图只能由面板层单点转发：
 * 复制一份 rename 状态，或把 pane 内部的 setState 透传进终端视图，都会制造第二套真相。
 */
export interface TerminalRenameRequest {
  /** 目标 pane；只有该 pane 会消费（避免多个 pane 同时抢一个请求）。 */
  paneId: string;
  terminalId: string;
}

/**
 * 每个 pane 的操作区（＋ / ⊟ / ⋯）与 tab 条需要的面板级动作。
 *
 * 全部以 `paneId`（显式 pane 或隐式 pane 常量）为作用域参数，避免把「当前是哪个
 * pane」的推断下沉到动作实现里。
 */
export interface TerminalPaneActions {
  /** ＋：新建终端到该 pane 所在的组；可指定服务端白名单里的 shell profile id。 */
  createTerminal(paneId: string, shellProfileId?: string): void;
  /**
   * 🗑：真终止（网关 `POST /kill`，强杀进程）。
   * 与 `closeTerminal`（tab ×，走 `/close` 优雅收尾）是两条不同的路径。
   */
  killTerminal(terminalId: string): void;
  /** ⊟ / ⋯ 方向拆分：POST 新终端后把该 pane 一分为二；方向缺省用 preferredSplitDirection。 */
  splitPane(paneId: string, direction?: TerminalSplitDirection): void;
  /** ⋯：把其他 tab 合并进该 pane 的组（纯函数层 insertTerminalIntoPane）。 */
  mergeOthersIntoPane(paneId: string): void;
  /** tab 单击：把该终端设为该组的 active（游离终端会先并入该组）。 */
  selectTerminal(paneId: string, terminalId: string, index?: number): void;
  /** tab × ：关闭单个终端。 */
  closeTerminal(terminalId: string): void;
  /**
   * 「关闭其他终端」：**服务端全量**执行，保留 `keepTerminalId`。
   *
   * 不要在调用方拼 id 列表：列表接口有取数上限，本地只有一页，拼出来的目标集合
   * 会漏掉被挤出这一页的终端（现场：点了关闭，tab 条上还有没关掉的）。
   * 固定终端由服务端自动跳过。
   */
  closeOtherTerminals(keepTerminalId: string): void;
  /**
   * 「关闭全部终端」：**服务端全量**执行（不受列表取数上限影响）。
   * 固定终端由服务端自动跳过（`includePinned` 默认 false）。
   */
  closeAllTerminals(): void;
  /**
   * 固定 / 取消固定一个终端（网关持久化，跨刷新 / 重启保持）。
   *
   * 固定项在 tab 条置顶，且不被上面两个批量关闭波及；单个 × 关闭仍生效。
   */
  setTerminalPinned(terminalId: string, pinned: boolean): void;
  renameTerminal(terminalId: string, name: string | null): void;
  /**
   * ⋯ / 历史面板：原地重启一个**已结束**的持久终端（同一 terminalId）。
   * 网关会把行状态改回 running 并保留退出前的回放缓冲；前端随后换一个重挂令牌，
   * 让 xterm 与输出流重建并重放历史。
   */
  restartTerminal(terminalId: string): void;
  /** ⋯：向 active 终端写入 Ctrl+L（仅持久前台终端可用）。 */
  clearTerminal(terminal: SessionTerminalView): void;
  /** T-11：分隔条拖拽松手 / 键盘调整时提交比例（**唯一**落盘入口）。 */
  setRatio(splitId: string, ratio: number): void;
  /**
   * T-12 drop：一次落盘。
   *
   * `tab-strip` 的插入位由调用方按真实 tab 中点细化、目标组由 `tabStripPaneId` 给出
   * （纯函数层两者都没有）；其余落点直接用 target 的语义。
   */
  moveTerminalByDrop(terminalId: string, target: TerminalDropTarget, tabStripPaneId?: string): void;
}

/** 每 pane 的终端视图都要用的面板级只读环境。 */
export interface TerminalViewEnvironment {
  gatewayUrl: string;
  token: string | null;
  sessionId: string | null;
  /** 只有持久前台终端能接收 stdin（与既有 ACTIVE_STATUSES 判定同源）。 */
  inputEnabled(terminal: SessionTerminalView): boolean;
  onWriteError(message: string): void;
  /**
   * 窗口标题缓存（terminalId → xterm `onTitleChange` 的 OSC 0/1/2 标题）。
   *
   * 由面板层持有：同一终端会因切 tab / 分屏移动反复挂载 xterm，标题必须在挂载
   * 之外存活，tab 条才能在未挂载（非 active tab）时也显示同一个名字。
   * 瞬态数据，不落盘 —— 窗口标题随 shell / TUI 实时变化，落盘没有意义。
   */
  terminalTitles: ReadonlyMap<string, string>;
  /** xterm 标题上报入口；空串 / null = 清空该终端的缓存标题。 */
  onTerminalTitleChange(terminalId: string, title: string | null): void;
  /**
   * 终端重挂令牌：重启成功后递增，`useTerminalSession` 据此重建 xterm 与输出流
   * （随后网关快照会回放退出前的输出）。缺省 0 表示「从未重启过」。
   */
  restartToken(terminalId: string): number;
}

export interface TerminalLayoutContextValue {
  /** 当前焦点 pane；面板层保证它总是指向一个存在的 pane。 */
  activePaneId: string;
  setActivePaneId(paneId: string): void;
  /** 归一后的布局（只读）；null = 单组隐式 pane。 */
  layout: TerminalLayout;
  /** 当前 pane 数（含隐式 pane）。 */
  paneCount: number;
  maxPanes: number;
  /** 视口 <768px 时为 'column'（只允许上下拆分），否则 'row'。 */
  preferredSplitDirection: TerminalSplitDirection;
  /** 面板内可见终端总数（判「当前组已包含所有终端」用）。 */
  totalTerminalCount: number;
  /** 宿主级 shell 配置；空数组 = 不可用（不渲染 profile 下拉，默认 shell 仍可用）。 */
  shellProfiles: readonly ShellProfileOption[];
  /** 正在执行创建 / 拆分的 pane；非 null 时全部操作入口禁用，避免重入。 */
  busyPaneId: string | null;
  /** T-12 拖拽预览（瞬态）；null = 当前没有 tab 拖拽。 */
  tabDrag: TerminalTabDragState | null;
  /** T-12：pointermove 期间高频更新预览（**不落盘**）；null 清除。 */
  setTabDrag(state: TerminalTabDragState | null): void;
  /** 内容区右键「重命名」请求（瞬态）；null = 没有待处理请求。 */
  renameRequest: TerminalRenameRequest | null;
  /** 发起重命名请求；由目标 pane 的行内重命名机制消费。 */
  requestRename(paneId: string, terminalId: string): void;
  /** 请求被消费（或会话切换）后清空；同一个请求只允许生效一次。 */
  clearRenameRequest(): void;
  view: TerminalViewEnvironment;
  actions: TerminalPaneActions;
}

export const TerminalLayoutContext = createContext<TerminalLayoutContextValue | null>(null);

/** 递归渲染器内使用；脱离提供者时立刻抛错而不是静默渲染成空。 */
export function useTerminalLayoutContext(): TerminalLayoutContextValue {
  const value = useContext(TerminalLayoutContext);
  if (value === null) {
    throw new Error('useTerminalLayoutContext 必须在 <TerminalLayoutContext> 内使用');
  }
  return value;
}
