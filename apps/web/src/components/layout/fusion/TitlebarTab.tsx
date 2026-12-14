/**
 * TitlebarTab — 单个会话标签组件。
 *
 * 功能：
 *  - 标题截断（max-width + ellipsis）
 *  - 快捷关闭按钮（标签 hover / 激活 / 键盘聚焦时显示）
 *  - 右键菜单（由父级 TitlebarTabContextMenu 承载）
 *  - 中键快捷关闭（浏览器习惯）
 *  - 拖拽手柄（HTML5 drag/drop，用于标签排序）
 *  - 活跃高亮
 *  - draft 状态指示（未关联 session 的草稿标签）
 *  - 会话图标（固定/自定义 emoji/对话模式）
 *
 * 交互态（hover / active / focus-visible）统一下沉到
 * `TitlebarTabStrip.css` 的 `.titlebar-tab-strip__tab*` 规则，避免内联样式
 * 覆盖伪类样式导致 hover 失效。
 */

import { memo, type MouseEvent as ReactMouseEvent } from 'react';
import type { SessionTab } from '../../../stores/ui/uiState.js';
import type { SessionDialogueMode } from '../../../utils/session/session-metadata.js';
import {
  formatSessionStatusDotLabel,
  resolveSessionStatusDot,
} from '../../../utils/session/session-state-label.js';

export interface TitlebarTabProps {
  tab: SessionTab;
  active: boolean;
  index: number;
  sessionIcon?: string;
  sessionDialogueMode?: SessionDialogueMode;
  sessionStateStatus?: 'idle' | 'running' | 'paused';
  /**
   * 最近一轮的终态结果（与 `sessionStateStatus` 正交）。
   *
   * `state_status` 只表达「此刻在不在跑」，失败后回落到 `idle`，只看它会让
   * 「刚炸过一轮」和「一直空闲」在标签上长得一模一样。侧栏会话行
   * （`SessionRowIcon`）早就有这个红点，顶栏没有——同一条会话在两个地方
   * 显示两种状态。
   */
  lastTurnStatus?: 'completed' | 'cancelled' | 'error' | null;
  isPinned?: boolean;
  /** 该标签的右键菜单是否正在展示（用于高亮当前操作的标签）。 */
  menuOpen?: boolean;
  /**
   * 交互回调全部以「标签 id」为参数，由父级传**引用稳定**的函数（`useCallback`），
   * 子组件内部再包一层闭包。
   *
   * 这么做完全是为了 `memo`：父级若写 `onClick={() => handleClickTab(tab.id)}`，
   * 每次渲染都会造一个新函数，`memo` 逐 prop 比较必然失效，标签栏在 20+ 标签时
   * 会随任意 store 变动全量重渲染。
   */
  onSelect: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onContextMenu: (tabId: string, event: ReactMouseEvent<HTMLDivElement>) => void;
  onDragStart: (index: number) => void;
  onDragOver: (index: number) => void;
  onDrop: () => void;
}

function TitlebarTabComponent({
  tab,
  active,
  index,
  sessionIcon,
  sessionDialogueMode,
  sessionStateStatus,
  lastTurnStatus,
  isPinned = false,
  menuOpen = false,
  onSelect,
  onCloseTab,
  onContextMenu,
  onDragStart,
  onDragOver,
  onDrop,
}: TitlebarTabProps) {
  const isDraft = tab.type === 'draft';
  const isStreaming = tab.streaming === true;
  // 状态点的判定与文案只认 `resolveSessionStatusDot`：侧栏会话行
  // （`SessionRowIcon`）读的是同一份，两处各写一段判断必然漂移。
  const dotTone = resolveSessionStatusDot(sessionStateStatus, lastTurnStatus);
  const isRunning = dotTone === 'running';
  const isPaused = dotTone === 'paused';
  const isFailed = dotTone === 'error';
  // 置顶与运行态是正交的两件事：图钉占掉图标位，但读屏仍要能听出这个会话
  // 在跑 / 在等审批 / 刚失败，否则「已固定」会把真实状态整个吞掉。
  const statusText = formatSessionStatusDotLabel(dotTone);
  const statusLabel = isPinned ? `已固定 · ${statusText}` : statusText;

  return (
    <div
      role="tab"
      aria-selected={active}
      draggable
      // 供激活项自动入视（useScrollActiveTitlebarTab）与测试按 id 定位。
      data-tab-id={tab.id}
      data-active={active ? 'true' : 'false'}
      data-menu-open={menuOpen ? 'true' : 'false'}
      className="titlebar-tab-strip__tab"
      onDragStart={() => onDragStart(index)}
      onDragOver={(e) => {
        e.preventDefault();
        onDragOver(index);
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDrop();
      }}
      onClick={() => onSelect(tab.id)}
      onContextMenu={(event) => onContextMenu(tab.id, event)}
      onMouseDown={(event) => {
        // 中键按下会触发浏览器自动滚动，这里拦截；关闭动作交给 onAuxClick。
        if (event.button === 1) {
          event.preventDefault();
        }
      }}
      onAuxClick={(event) => {
        if (event.button !== 1) {
          return;
        }
        event.preventDefault();
        onCloseTab(tab.id);
      }}
      title={tab.title}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        padding: '0 4px 0 10px',
        height: 28,
        minHeight: 28,
        borderRadius: 6,
        fontSize: 12,
        fontWeight: active ? 600 : 500,
        cursor: 'pointer',
        flexShrink: 0,
        maxWidth: 280,
        userSelect: 'none',
        whiteSpace: 'nowrap',
      }}
    >
      {/* Session icon (pinned/custom emoji/dialogue mode) */}
      {!isDraft && tab.type === 'session' && (
        <span
          className="titlebar-tab-strip__tab-icon"
          data-active={active ? 'true' : 'false'}
          data-pinned={isPinned ? 'true' : 'false'}
          aria-label={statusLabel}
          title={statusLabel}
          style={{
            position: 'relative',
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 16,
            height: 16,
            borderRadius: 4,
          }}
        >
          {isPinned ? (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="12" y1="17" x2="12" y2="22" />
              <path d="M5 17H19V15L17 9V4H18V2H6V4H7V9L5 15V17Z" />
            </svg>
          ) : sessionIcon ? (
            <span aria-hidden="true" style={{ fontSize: 12, lineHeight: 1 }}>
              {sessionIcon}
            </span>
          ) : sessionDialogueMode === 'coding' ? (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="16 18 22 12 16 6" />
              <polyline points="8 6 2 12 8 18" />
            </svg>
          ) : sessionDialogueMode === 'programmer' ? (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="2" y="4" width="20" height="16" rx="2" />
              <path d="M8 9l-3 3 3 3" />
              <path d="M16 9l3 3-3 3" />
              <path d="M12 7l-2 10" />
            </svg>
          ) : (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          )}
          {/* Running indicator */}
          {isRunning && (
            <span
              aria-hidden="true"
              style={{
                position: 'absolute',
                bottom: -1,
                right: -1,
                width: 5,
                height: 5,
                borderRadius: '50%',
                background: 'var(--success)',
                boxShadow: '0 0 4px var(--success)',
                animation: 'pulse 1.5s ease-in-out infinite',
              }}
            />
          )}
          {/* Paused indicator */}
          {isPaused && (
            <span
              aria-hidden="true"
              style={{
                position: 'absolute',
                bottom: -1,
                right: -1,
                width: 5,
                height: 5,
                borderRadius: '50%',
                background: 'var(--warning)',
              }}
            />
          )}
          {/* Failed indicator：与侧栏会话行的红点同源（`last_turn_status`） */}
          {isFailed && (
            <span
              aria-hidden="true"
              style={{
                position: 'absolute',
                bottom: -1,
                right: -1,
                width: 5,
                height: 5,
                borderRadius: '50%',
                background: 'var(--danger)',
                boxShadow: '0 0 4px var(--danger)',
              }}
            />
          )}
        </span>
      )}
      {/* Draft indicator dot */}
      {isDraft && (
        <span
          aria-hidden="true"
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: 'var(--fg-muted)',
            flexShrink: 0,
            opacity: 0.6,
          }}
        />
      )}
      <span
        style={{
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          maxWidth: 220,
        }}
      >
        {tab.title}
      </span>
      {/* Streaming indicator */}
      {isStreaming && (
        <span
          aria-label="正在生成"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 2,
            flexShrink: 0,
          }}
        >
          <span
            style={{
              width: 4,
              height: 4,
              borderRadius: '50%',
              background: 'var(--accent)',
              animation: 'pulse 1.5s ease-in-out infinite',
            }}
          />
          <span
            style={{
              width: 4,
              height: 4,
              borderRadius: '50%',
              background: 'var(--accent)',
              animation: 'pulse 1.5s ease-in-out 0.2s infinite',
            }}
          />
          <span
            style={{
              width: 4,
              height: 4,
              borderRadius: '50%',
              background: 'var(--accent)',
              animation: 'pulse 1.5s ease-in-out 0.4s infinite',
            }}
          />
        </span>
      )}
      {/* 快捷关闭：标签 hover / 激活 / 键盘聚焦时显示（见 TitlebarTabStrip.css） */}
      <button
        type="button"
        aria-label="关闭标签"
        title="关闭标签"
        className="titlebar-tab-strip__tab-close"
        onClick={(e) => {
          e.stopPropagation();
          onCloseTab(tab.id);
        }}
        onMouseDown={(e) => {
          e.stopPropagation();
        }}
        onContextMenu={(e) => {
          e.stopPropagation();
        }}
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="6" y1="6" x2="18" y2="18" />
          <line x1="18" y1="6" x2="6" y2="18" />
        </svg>
      </button>
    </div>
  );
}

/**
 * 标签栏在 20+ 标签时，任意一次 store 变动（例如别的会话的 `state_status` 变化）
 * 都会重渲整个标签栏；包一层 `memo` 后只有 props 真变了的标签才重建 DOM。
 * 前提是父级所有回调都引用稳定（见 `TitlebarTabProps` 的说明）。
 */
export const TitlebarTab = memo(TitlebarTabComponent);
