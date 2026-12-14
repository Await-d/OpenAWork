/**
 * TerminalTabStrip — 终端抽屉第 2 行左侧：当前可接管终端的 tab 列表。
 *
 * 行内重命名、关闭 ×、空态都在这里；tab 的存在性由 `useSessionTerminals`
 * 决定，本组件只负责渲染调用方传进来的活跃列表。
 *
 * T-12：本组件是**表现层**，tab 拖拽的手势状态机由 `TerminalPane` 通过
 * `drag` 绑定注入（它拿得到面板级 context 与布局树）。不传 `drag` 时（如单测
 * 直接渲染 tab 条）只保留原有的点击 / 重命名 / 关闭行为。
 */

import {
  useEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { isImeComposingKeyboardEvent } from '@openAwork/shared-ui';
import type { SessionTerminalView } from '../../conversation-runtime/terminals/terminals-api.js';
import {
  isTerminalProducing,
  isUserTerminal,
} from '../../conversation-runtime/terminals/terminal-ownership.js';
import { useHorizontalWheelScroll } from '../../../hooks/use-horizontal-wheel-scroll.js';
import { useHorizontalOverflow } from '../../../hooks/use-horizontal-overflow.js';
import { CloseIcon, PinIcon } from './TerminalIcons.js';
import { TerminalTabOverflowMenu } from './TerminalTabOverflowMenu.js';

/**
 * tab 显示标签的优先级：用户自定义名 > agent 描述 > 窗口标题 > 命令前三个词 > `终端 N`。
 *
 * 窗口标题来自 shell / TUI 自己设置的窗口名（pty 里的 OSC 0/1/2 转义，经 xterm
 * `onTitleChange` 上报），用户在不重命名时就能看到真实进程名（`vim README.md` /
 * `npm run dev` / `ssh host`…），而不是位置味的 `终端 1`。描述排在标题前是因为
 * agent 终端的中文摘要比同一台机器上高度重复的 `user@host: ~/dir` 更有辨识度。
 *
 * 抽成导出函数是因为「⋯ → 重命名」需要和 tab 上显示的文案完全一致地预填。
 */
export function terminalTabLabel(
  term: SessionTerminalView,
  index: number,
  windowTitle?: string | null,
): string {
  if (term.name && term.name.trim().length > 0) {
    return term.name.trim();
  }
  if (term.description && term.description.trim().length > 0) {
    const desc = term.description.trim();
    return desc.length > 24 ? `${desc.slice(0, 22)}…` : desc;
  }
  const title = windowTitle?.trim();
  if (title !== undefined && title.length > 0) {
    return title.length > 24 ? `${title.slice(0, 22)}…` : title;
  }
  if (term.toolName === 'quick_terminal') {
    return `终端 ${index + 1}`;
  }
  if (term.command && term.command.length > 0) {
    const trimmed = term.command.trim().split(/\s+/).slice(0, 3).join(' ');
    return trimmed.length > 24 ? `${trimmed.slice(0, 22)}…` : trimmed;
  }
  return `终端 ${index + 1}`;
}

/**
 * 已结束、但仍留在 tab 条上的状态（与 `QuickTerminalPanel` 的保留集合同源）。
 *
 * 为什么需要视觉标识：这些条目是被**刻意保留**下来供「原地重启」的，但 shell 已经
 * 不在，用户敲键盘不会有任何反应。只靠内容区的「[终端已结束]」提示太晚 —— 必须在
 * tab 上一眼可辨，否则会被读成「终端卡住了」。
 */
export const CLOSED_TAB_STATUSES: ReadonlySet<string> = new Set([
  'exited',
  'timeout',
  'spawn_error',
  'stale',
]);

/**
 * tab 的可访问名：把「已固定 / 已结束 / 我的终端」拼成括号后缀。
 *
 * 三者可以**并存**（固定的、用户自己的、已结束的终端），所以不能写成互斥的三元 ——
 * 旧实现只有 `isClosed ? … : isUser ? … : undefined`，同时成立时只剩前者，
 * 读屏用户会丢掉「这是我固定的那个」这条信息。
 * 全为假时返回 `undefined`：普通 agent tab 不需要一个等于 label 的冗余名字。
 */
export function buildTabAriaLabel(
  label: string,
  state: { pinned: boolean; closed: boolean; user: boolean },
): string | undefined {
  const tags = [
    state.pinned ? '已固定' : null,
    state.closed ? '已结束，可重启' : null,
    state.user ? '我的终端' : null,
  ].filter((tag): tag is string => tag !== null);
  return tags.length > 0 ? `${label}（${tags.join('，')}）` : undefined;
}

/**
 * T-12 tab 拖拽绑定（由 `TerminalPane` 注入）。
 *
 * `pointerdown` 在**被按下的 tab** 上起手；后续的 `pointermove` / `pointerup` /
 * `pointercancel` 由持有者 `TerminalPane` 挂到 **window** 上，而不是挂在 tab 条容器
 * 上等 pointer capture 重定向后再冒泡：capture 的重定向语义在部分 WebView / 非
 * Chromium 引擎上并不可靠，一旦不生效就会表现为「按下无跟手、无预览」。挂 window
 * 与引擎无关，且指针拖出面板（detach）时也能持续跟随。
 */
export interface TerminalTabDragBinding {
  /** 当前正在拖拽的终端（跨组共享，用于 tab 的弱化样式与点击抑制）。 */
  draggingTerminalId: string | null;
  /** 本组 tab 条是否为 `tab-strip` 落点（用于落点高亮）。 */
  dropOnStrip: boolean;
  onTabPointerDown(terminalId: string, event: ReactPointerEvent<HTMLDivElement>): void;
  /** Tab 聚焦在 tab 上时的键盘替代：Alt+←/→ 组内重排、Alt+Shift+←/→ 移到相邻组。 */
  onTabKeyDown(terminalId: string, event: ReactKeyboardEvent<HTMLDivElement>): void;
}

export interface TerminalTabStripProps {
  terminals: readonly SessionTerminalView[];
  activeId: string | null;
  /**
   * 窗口标题缓存（terminalId → OSC 标题）；缺省 = 无标题，标签按既有优先级回落。
   * 由 pane 从面板级环境透传（见 `TerminalViewEnvironment.terminalTitles`）。
   */
  terminalTitles?: ReadonlyMap<string, string>;
  /**
   * 所属 pane（分屏时是该组 id；无分屏的单组由调用方传隐式 pane 常量）。
   * 只做 DOM 标注（`data-pane-id`），供命中判定 / 测试定位用。
   */
  paneId?: string;
  /** 正在行内重命名的 terminalId；非空时该 tab 渲染输入框。 */
  renamingId: string | null;
  renameValue: string;
  /** T-12：tab 拖拽绑定；缺省 = 拖拽整体禁用。 */
  drag?: TerminalTabDragBinding;
  /**
   * 右键 / 键盘菜单键某 tab：上报该 terminalId 与该 tab 的视口坐标，
   * 由 `TerminalPane` 打开共享的 `TerminalContextMenu`。
   * 本组件是表现层，只上报事件、不持有菜单状态（与 `drag` 同一纪律）。
   */
  onTabContextMenu?: (terminalId: string, position: { x: number; y: number }) => void;
  onSelect: (terminalId: string) => void;
  onStartRename: (terminalId: string, currentLabel: string) => void;
  onRenameValueChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onClose: (terminalId: string) => void;
}

export function TerminalTabStrip({
  terminals,
  activeId,
  terminalTitles,
  paneId,
  renamingId,
  renameValue,
  drag,
  onTabContextMenu,
  onSelect,
  onStartRename,
  onRenameValueChange,
  onCommitRename,
  onCancelRename,
  onClose,
}: TerminalTabStripProps) {
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  // tab 条是单行横向滚动容器：终端一多就只剩横向滚动条，而鼠标滚轮只产生纵向增量，
  // 不接管的话用户只能去拖那条 35px 高、细到几乎点不中的滚动条。
  const { ref: tabListRef, attachRef: attachTabListRef } =
    useHorizontalWheelScroll<HTMLDivElement>();

  // 溢出（超出可视宽度）时挂「全部终端」收纳入口：agent 一次对话可能同时挂十几个
  // 终端，只有滚轮才能找到后面那些。判据与顶栏会话标签同一个 hook。
  const tabListOverflowing = useHorizontalOverflow(tabListRef, terminals.length);

  /**
   * 每个 tab 的派生信息（文案 / 已结束 / 产出中 / 归属）一次算完。
   *
   * 这段以前写在渲染的 `map` 里：任意一次重渲（终端输出、面板尺寸变化、父级
   * 任意 state）都要为每个 tab 重跑 `terminalTabLabel`（内含多次 `trim` / `slice` /
   * 字符串拼接）。收进 `useMemo` 后，只有终端列表或标题缓变动才重算。
   *
   * 为什么**不**把 tab 抽成 `memo` 子组件：上游 `terminals` 每次列表刷新都会重建
   * 数组项对象（SSE 事件 + 轮询合并），`term` 的引用身份不稳定，`memo` 命中率不可靠；
   * 而把回调等下推到 `TerminalPane` 稳定化会动到拖拽绑定的引用契约（见上方 T-12
   * 注释），收益不抵风险。
   */
  const tabVisuals = useMemo(() => {
    const result = new Map<
      string,
      { label: string; closed: boolean; user: boolean; producing: boolean }
    >();
    terminals.forEach((term, index) => {
      const closed = CLOSED_TAB_STATUSES.has(term.status);
      result.set(term.terminalId, {
        label: terminalTabLabel(term, index, terminalTitles?.get(term.terminalId)),
        closed,
        user: isUserTerminal(term),
        // 已结束的终端不再产出：脉冲点与排序用的是同一个 `isTerminalProducing`。
        producing: !closed && isTerminalProducing(term),
      });
    });
    return result;
  }, [terminalTitles, terminals]);

  useEffect(() => {
    if (renamingId === null) return;
    const input = renameInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [renamingId]);

  return (
    <>
      <div
        className="terminal-tab-strip__list"
        ref={attachTabListRef}
        data-testid="terminal-tab-strip"
        data-pane-id={paneId}
        data-drop-strip={drag?.dropOnStrip ? 'true' : undefined}
      >
        {terminals.length === 0 ? (
          <span className="terminal-tab-strip__empty">暂无运行中的终端 · 点击 ＋ 新建</span>
        ) : (
          terminals.map((term) => {
            const isActive = term.terminalId === activeId;
            const isRenaming = renamingId === term.terminalId;
            // 归属与活跃度：tab 条上要能一眼分出「我的终端」与 agent 的后台终端，
            // 并看出哪个正在产出（判据与列表排序共用 `terminal-ownership`）。
            const visual = tabVisuals.get(term.terminalId);
            const label = visual?.label ?? term.terminalId;
            const isClosed = visual?.closed ?? false;
            const isUser = visual?.user ?? false;
            const producing = visual?.producing ?? false;
            return (
              <div
                key={term.terminalId}
                className="terminal-tab"
                data-active={isActive ? 'true' : 'false'}
                data-status={isClosed ? 'closed' : undefined}
                data-pinned={term.pinned === true ? 'true' : undefined}
                data-source={isUser ? 'user' : 'agent'}
                data-producing={producing ? 'true' : undefined}
                data-testid={`terminal-tab-${term.terminalId}`}
                data-terminal-id={term.terminalId}
                data-dragging={drag?.draggingTerminalId === term.terminalId ? 'true' : undefined}
                onKeyDown={
                  drag === undefined && onTabContextMenu === undefined
                    ? undefined
                    : (event) => {
                        // Shift+F10 / ContextMenu 键 = 键盘版右键（VS Code 同款）：
                        // 锚点取 tab 自身矩形，菜单贴着该 tab 弹出。
                        // 行内重命名时让位给输入框（与 onContextMenu 同一抑制口径）。
                        if (onTabContextMenu !== undefined && !isRenaming) {
                          const wantsMenu =
                            event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
                          if (wantsMenu) {
                            event.preventDefault();
                            const rect = event.currentTarget.getBoundingClientRect();
                            onTabContextMenu(term.terminalId, { x: rect.left, y: rect.bottom });
                            return;
                          }
                        }
                        drag?.onTabKeyDown(term.terminalId, event);
                      }
                }
                onContextMenu={
                  onTabContextMenu === undefined
                    ? undefined
                    : (event) => {
                        // 行内重命名期间保留浏览器原生编辑菜单（剪切 / 复制 / 粘贴 / 全选）：
                        // 输入框有焦点时它的文本语义优先于 tab 菜单。
                        if (isRenaming) return;
                        event.preventDefault();
                        onTabContextMenu(term.terminalId, { x: event.clientX, y: event.clientY });
                      }
                }
                /**
                 * 点选 / 双击重命名挂在**容器**上，而不是 label 按钮上：
                 * 拖拽的 `pointerdown` 调了 `preventDefault()`（阻断原生拖拽），
                 * 且 tab 内还有独立的关闭按钮 —— 容器级处理能让「点空白处」也不落空，
                 * 并与拖拽后的 click 抑制（onSelect 内的 takeClickSuppression）串在同一条链上。
                 * jsdom 与真实浏览器下都能拿到这条事件。
                 */
                onClick={(event) => {
                  if (isRenaming) return;
                  // 关闭按钮有自己的语义（并且它的 pointerdown 不起拖、不捕获），交给它自己处理。
                  if ((event.target as HTMLElement).closest('.terminal-tab__close')) return;
                  // 双击的第二下只服务重命名，避免顺带多切一次 active。
                  if (event.detail > 1) return;
                  onSelect(term.terminalId);
                }}
                onDoubleClick={() => {
                  if (isRenaming) return;
                  onStartRename(term.terminalId, label);
                }}
                onPointerDown={
                  drag === undefined || isRenaming
                    ? undefined
                    : (event) => {
                        // 关闭按钮与重命名输入框有自己的语义，不在它们身上起拖。
                        if ((event.target as HTMLElement).closest('.terminal-tab__close')) return;
                        drag.onTabPointerDown(term.terminalId, event);
                      }
                }
              >
                {/*
                固定标识（accent 徽章块：底色 + 描边 + 实心图钉，形态与路径见
                `TerminalIcons.PinIcon`）。

                为什么不用 emoji：跨平台字形差异大、且会带颜色与行高抖动；
                这里用 `currentColor`，颜色交给 CSS 的 accent 变量。

                形态与尺寸都是被用户反馈推着改的：首版 11px `fill="none"` 细描边，
                第二版 12px「圆 + 斜线」（在 22px 高的深色 tab 里像一颗气球），
                第三版 13px 实心图钉裸图标 —— 三版都被读成「固定了跟没固定一样」。
                现在改成**徽章块**：15px 图标 + 1px 描边 + 14% accent 底，合计 17px。
                裸图标只提供「一个点」，徽章块提供一个**形状** —— 扫视一排 tab 时
                先看到块、再看到块里是什么，这才是一眼可辨。

                尺寸上限由 tab 高度决定：22px 的 tab 里 17px 已占去 77%，再大就顶到
                上下边缘（CSS 侧不再加 padding 也是同一原因）。

                语义只在视觉层（`aria-hidden`）：状态已进 label 的 aria-label（见
                `buildTabAriaLabel`）与 `data-pinned`，不给 tab 叠一层重复的读屏噪音。
              */}
                {term.pinned === true ? (
                  <PinIcon
                    size={15}
                    className="terminal-tab__pin"
                    testId={`terminal-tab-pin-${term.terminalId}`}
                  />
                ) : null}
                {isClosed ? (
                  <span
                    className="terminal-tab__status"
                    data-testid={`terminal-tab-status-${term.terminalId}`}
                    aria-hidden="true"
                  />
                ) : null}
                {producing ? (
                  <span
                    className="terminal-tab__pulse"
                    data-testid={`terminal-tab-pulse-${term.terminalId}`}
                    aria-hidden="true"
                  />
                ) : null}
                {isRenaming ? (
                  <input
                    ref={renameInputRef}
                    className="terminal-tab__rename"
                    type="text"
                    aria-label="重命名终端"
                    // 重命名期间不接管面板级快捷键（同上）
                    data-terminal-ui-input=""
                    value={renameValue}
                    onChange={(event) => onRenameValueChange(event.target.value)}
                    onBlur={onCommitRename}
                    onKeyDown={(event) => {
                      if (isImeComposingKeyboardEvent(event)) return;
                      if (event.key === 'Enter') onCommitRename();
                      if (event.key === 'Escape') onCancelRename();
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="terminal-tab__label"
                    aria-current={isActive ? 'true' : undefined}
                    aria-label={buildTabAriaLabel(label, {
                      pinned: term.pinned === true,
                      closed: isClosed,
                      user: isUser,
                    })}
                    title={`${term.pinned === true ? '已固定（不会被「关闭其他 / 关闭全部」关掉）· ' : ''}${
                      isUser ? '我的终端 · ' : ''
                    }${term.command} · ${term.cwd}\n${
                      isClosed ? '已结束（可重启）· ' : ''
                    }双击重命名 · 拖拽可移动 / 拆分`}
                  >
                    {label}
                  </button>
                )}
                <button
                  type="button"
                  className="terminal-tab__close"
                  aria-label={`关闭终端 ${label}`}
                  title={`关闭 ${label}`}
                  onClick={() => onClose(term.terminalId)}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            );
          })
        )}
      </div>
      {/*
      收纳入口放在 tab 条**同级**（而不是容器内部）：容器是 `overflow-x: auto`，
      放进去会跟着一起横向滚动、被裁在可视区外。
    */}
      {terminals.length > 1 && tabListOverflowing ? (
        <TerminalTabOverflowMenu
          terminals={terminals}
          activeId={activeId}
          terminalTitles={terminalTitles}
          onSelect={onSelect}
          onClose={onClose}
        />
      ) : null}
    </>
  );
}
