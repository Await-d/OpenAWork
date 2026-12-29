/**
 * InteractiveTerminalView — 把一个 `xterm.js` 实例绑到单个后端终端，
 * 并挂上交互浮层（搜索条 / 右键菜单 / 滚动到底 / 粘贴确认 / 提示条）。
 *
 * 编排层职责：状态由 `useTerminalSession` 提供（SSE 增量回放、输入合并、
 * 尺寸同步、快捷键、剪贴板），这里只负责把状态渲染成可访问的 UI。
 *
 * 交互能力（T-01 ~ T-04）：
 *  - 搜索：Ctrl/⌘+F，SearchAddon 增量查找 + 「无结果」反馈；
 *  - 剪贴板：Ctrl/⌘+Shift+C / +Shift+V，走输入队列而非 `term.paste()`；
 *    **读不到剪贴板时**（http + 内网 IP 没有 Clipboard API）`+Shift+V` 放行给浏览器
 *    原生粘贴，右键「粘贴」改为进入等待粘贴状态（引导浮层 + 捕获一次 `paste`）——
 *    详见 `terminal-key-handlers.ts` 与 `TerminalNativePastePrompt`；
 *  - 清屏：Ctrl/⌘+K 清本地缓冲，Ctrl/⌘+L 发 `\x0c` 交给 shell；
 *  - 右键菜单：面板命令段（新建 / 拆分 / 终止 / 重命名 / 关闭）+ 复制 / 引用选中内容到对话 /
 *    引用终端输出到对话 / 粘贴 / 全选 / 清屏 / 搜索 / 选中即复制；
 *  - 焦点环：容器 `:focus-within` 显示 accent 描边。
 */

import type { SessionTerminalView } from '../../conversation-runtime/terminals/terminals-api.js';
import { TerminalContextMenu, type TerminalContextMenuItem } from './TerminalContextMenu.js';
import { TerminalNativePastePrompt } from './TerminalNativePastePrompt.js';
import { TerminalPasteConfirm } from './TerminalPasteConfirm.js';
import { TerminalScrollToBottomButton } from './TerminalScrollToBottomButton.js';
import { TerminalSearchBar } from './TerminalSearchBar.js';
import {
  DEGRADED_TERMINAL_HINT,
  DEGRADED_TERMINAL_LABEL,
  canRebuildAsInteractive,
  rebuildActionLabel,
  rebuildActionTitle,
} from './terminal-degraded-repair.js';
import { useTerminalSession } from './use-terminal-session.js';
import './terminal-overlay.css';

interface InteractiveTerminalViewProps {
  gatewayUrl: string;
  token: string | null;
  sessionId: string | null;
  terminal: SessionTerminalView;
  /** Whether the user can type into this terminal (persistent terminals only). */
  inputEnabled: boolean;
  /** 写失败 / 剪贴板失败的上报通道，接到宿主面板已有的 error 条。 */
  onWriteError?: (message: string) => void;
  /**
   * 窗口标题上报（xterm `onTitleChange`，源是 pty 的 OSC 0/1/2 转义）；
   * 宿主面板缓存后供 tab 标签使用。
   */
  onTitleChange?: (title: string | null) => void;
  /**
   * 内容区右键菜单的**面板命令段**（新建 / 拆分 / 终止 / 重命名 / 关闭）。
   * 由 pane 提供：本组件只负责把它与剪贴板项拼在一起（见 useTerminalSession）。
   */
  menuItems?: TerminalContextMenuItem[];
  /** 原地重启令牌：变化即重建 xterm 与输出流（见 `useTerminalSession`）。 */
  restartToken?: number;
  /**
   * 「以交互终端重建」入口：仅在 `canRebuildAsInteractive(terminal)` 为真时展示。
   * 由 pane 接到 `paneActions.restartTerminal`（同一 terminalId 原地重启，
   * 网关会把新进程的 PTY 能力写回行元数据）。
   */
  onRebuildInteractive?: (terminalId: string) => void;
}

export function InteractiveTerminalView({
  gatewayUrl,
  token,
  sessionId,
  terminal,
  inputEnabled,
  onWriteError,
  onTitleChange,
  menuItems,
  restartToken,
  onRebuildInteractive,
}: InteractiveTerminalViewProps) {
  const session = useTerminalSession({
    gatewayUrl,
    token,
    sessionId,
    terminal,
    inputEnabled,
    onWriteError,
    onTitleChange,
    menuItems,
    restartToken,
  });

  // containerRef 刻意先取出再用，不要「简化」回 `ref={session.containerRef}`。
  //
  // React Compiler 默认开启 `enableTreatRefLikeIdentifiersAsRefs`，会把名字以
  // `Ref` 结尾的成员访问一律当作「渲染期访问 ref」，进而放弃优化整个组件
  // （报 Cannot access refs during render）。解构后按普通局部变量传递即可正常编译，
  // 行为完全等价——本组件只把 ref 对象交给 `ref=`，从不读取 `.current`。
  const { containerRef } = session;

  const streamHint =
    session.streamStatus === 'reconnecting'
      ? '输出流中断 · 正在重连'
      : session.streamStatus === 'closed'
        ? '输出流已断开'
        : null;
  /**
   * 管道后端（显式 `interactive === false`）没有真实 PTY：命令仍可执行，但没有
   * 行编辑 / 方向键 / Tab 补全 / TUI。明确告知降级范围，避免被误判成按键失灵；
   * 能力未知（缺省）不提示，防止对旧后端误报。
   */
  const degraded = terminal.interactive === false;
  /**
   * 「以交互终端重建」入口是否可用。
   *
   * `restartToken > 0` 表示**本标签里重开过**：重开换的是新进程，网关已把新进程的
   * 能力写回行元数据。此时若仍显示降级，说明当前运行时确实没有 PTY —— 再点一次只会
   * 得到同样的结果，于是收掉按钮、换成明确结论，而不是留一个「点了没用」的入口。
   */
  const rebuiltAlready = (restartToken ?? 0) > 0;
  const rebuiltWithoutPty = rebuiltAlready && degraded;
  const repairable = degraded && !rebuiltWithoutPty && canRebuildAsInteractive(terminal);

  return (
    <div className="terminal-root" data-testid={`terminal-view-${terminal.terminalId}`}>
      <div
        ref={containerRef}
        className="terminal-surface"
        data-testid="terminal-surface"
        tabIndex={0}
        role="group"
        aria-label="终端输入区"
        onClick={session.focusTerminal}
      />
      {/* 搜索条在 375px 下会占满顶部，重连提示这时让位，避免两块浮层相撞。 */}
      {streamHint && !session.searchOpen ? (
        <span className="terminal-stream-chip" role="status" data-testid="terminal-stream-chip">
          <span className="terminal-stream-chip__dot" aria-hidden="true" />
          {streamHint}
        </span>
      ) : null}
      {degraded && !session.searchOpen ? (
        <span
          className="terminal-degraded-chip"
          role="status"
          data-testid="terminal-degraded-chip"
          title={DEGRADED_TERMINAL_HINT}
        >
          <span className="terminal-degraded-chip__dot" aria-hidden="true" />
          <span className="terminal-degraded-chip__label">{DEGRADED_TERMINAL_LABEL}</span>
          {rebuiltWithoutPty ? (
            // 重建后仍是管道后端：说明当前运行时确实没有 PTY，别再给一个点了也
            // 不会再变好的按钮（点第二次只会得到同样的结果）。
            <span className="terminal-degraded-chip__note">当前运行时无 PTY</span>
          ) : null}
          {repairable && onRebuildInteractive ? (
            <button
              type="button"
              className="terminal-degraded-chip__action"
              data-testid="terminal-degraded-rebuild"
              title={rebuildActionTitle()}
              onClick={() => onRebuildInteractive(terminal.terminalId)}
            >
              {rebuildActionLabel()}
            </button>
          ) : null}
        </span>
      ) : null}
      <TerminalSearchBar
        open={session.searchOpen}
        onClose={session.closeSearch}
        onFindNext={session.findNext}
        onFindPrevious={session.findPrevious}
      />
      {session.atBottom ? null : <TerminalScrollToBottomButton onClick={session.scrollToBottom} />}
      {session.contextMenu ? (
        <TerminalContextMenu
          x={session.contextMenu.x}
          y={session.contextMenu.y}
          items={session.contextMenuItems}
          onClose={session.closeContextMenu}
        />
      ) : null}
      {session.pastePrompt ? (
        <TerminalPasteConfirm
          summary={session.pastePrompt}
          onConfirm={session.confirmPaste}
          onCancel={session.cancelPaste}
        />
      ) : null}
      {session.nativePaste && !session.pastePrompt ? (
        <TerminalNativePastePrompt
          reason={session.nativePaste.reason}
          onCancel={session.cancelNativePaste}
        />
      ) : null}
      {session.notice && !session.pastePrompt && !session.nativePaste ? (
        <div className="terminal-notice" role="status" data-testid="terminal-notice">
          <span>{session.notice}</span>
          <button
            type="button"
            className="terminal-notice__dismiss"
            onClick={session.dismissNotice}
            aria-label="关闭提示"
          >
            关闭
          </button>
        </div>
      ) : null}
    </div>
  );
}
