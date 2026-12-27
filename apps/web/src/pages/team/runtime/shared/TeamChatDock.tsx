/**
 * team-chat-dock · 视图内对话面板（画布视图 / 3D 视图共用）
 *
 * 右侧停靠 / 浮层的对话面板：消息渲染与输入框直接复用 `TeamConversationView`
 * （与画布视图同一份消息流与 composer），布局状态由 `useTeamChatDock` 提供。
 * 收起时保持挂载，避免草稿与已加载消息丢失。
 */

import { memo } from 'react';
import type { LayerMessages } from '../../conversation/extras/team-layer-messages.js';
import { TeamConversationView } from '../../conversation/TeamConversationView.js';
import type { TeamChatDockController } from './use-team-chat-dock.js';
import './team-chat-dock.css';

export interface TeamChatDockProps<T extends HTMLElement> {
  dock: TeamChatDockController<T>;
  /** 团队主会话（接待层）id；为空时不渲染对话面板。 */
  sessionId: string | null | undefined;
  /** 无障碍名称：画布视图「画布内对话」/ 3D 视图「3D 视图对话」。 */
  ariaLabel: string;
  /** 是否启用 composer 输入（与画布视图同源）。 */
  composerEnabled?: boolean;
  classicWorkbench?: boolean;
  /** 紧凑顶部当前状态卡（画布视图在有失败节点时开启）。 */
  compactCurrentState?: boolean;
  onOpenSession?: (sessionId: string) => void;
  onLayerMessagesChange?: (layers: LayerMessages[]) => void;
  eyebrow?: string;
  title?: string;
  subtitle?: string;
}

interface ChatDockConversationProps {
  sessionId: string;
  composerEnabled: boolean;
  classicWorkbench: boolean;
  compactCurrentState: boolean;
  onOpenSession?: (sessionId: string) => void;
  onLayerMessagesChange?: (layers: LayerMessages[]) => void;
}

/**
 * 对话树与面板布局解耦：拖拽调宽 / 开合面板只会重渲染 TeamChatDock 外壳，
 * 不会连带重渲染整个 TeamConversationView（消息列表 + composer）。
 */
const ChatDockConversation = memo(function ChatDockConversation({
  sessionId,
  composerEnabled,
  classicWorkbench,
  compactCurrentState,
  onOpenSession,
  onLayerMessagesChange,
}: ChatDockConversationProps) {
  return (
    <TeamConversationView
      key={sessionId}
      sessionId={sessionId}
      composerEnabled={composerEnabled}
      classicWorkbench={classicWorkbench}
      compact
      compactCurrentState={compactCurrentState}
      onOpenSession={onOpenSession}
      onLayerMessagesChange={onLayerMessagesChange}
    />
  );
});

function TeamChatDockComponent<T extends HTMLElement>({
  dock,
  sessionId,
  ariaLabel,
  composerEnabled = false,
  classicWorkbench = false,
  compactCurrentState = false,
  onOpenSession,
  onLayerMessagesChange,
  eyebrow = 'CONVERSATION',
  title = '对话',
  subtitle = '接待层 · 主会话',
}: TeamChatDockProps<T>) {
  if (!sessionId) return null;
  return (
    <>
      {dock.visible ? (
        <div
          className={`team-chat-dock__resizer${dock.resizing ? ' is-dragging' : ''}`}
          role="separator"
          aria-label="调整对话面板宽度"
          aria-orientation="vertical"
          aria-valuemin={dock.minWidth}
          aria-valuemax={dock.widthLimit}
          aria-valuenow={dock.effectiveWidth}
          tabIndex={0}
          title="拖动调整对话宽度，双击恢复默认"
          onPointerDown={dock.handleResizerPointerDown}
          onDoubleClick={dock.handleResizerDoubleClick}
          onKeyDown={dock.handleResizerKeyDown}
        />
      ) : null}
      <aside
        className="team-chat-dock"
        aria-label={ariaLabel}
        hidden={!dock.visible}
        style={{ width: dock.effectiveWidth }}
      >
        <header className="team-chat-dock__head">
          <div>
            <p className="team-chat-dock__eyebrow">{eyebrow}</p>
            <h2 className="team-chat-dock__title">
              {title} <span>{subtitle}</span>
            </h2>
          </div>
          <button
            type="button"
            className="team-chat-dock__collapse"
            aria-label="收起对话面板"
            title="收起对话"
            onClick={dock.close}
          >
            ›
          </button>
        </header>
        <div className="team-chat-dock__body">
          <ChatDockConversation
            sessionId={sessionId}
            composerEnabled={composerEnabled}
            classicWorkbench={classicWorkbench}
            compactCurrentState={compactCurrentState}
            onOpenSession={onOpenSession}
            onLayerMessagesChange={onLayerMessagesChange}
          />
        </div>
      </aside>
    </>
  );
}

export const TeamChatDock = memo(TeamChatDockComponent) as typeof TeamChatDockComponent;
