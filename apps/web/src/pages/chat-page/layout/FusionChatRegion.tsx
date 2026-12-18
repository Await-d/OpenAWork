/**
 * FusionChatRegion —— fusion 分支的 `<ChatConversationView>` 渲染区域。
 *
 * P1 组装层瘦身：本容器消费 `useChatConversationViewProps` 产出的公共
 * `model`，只负责 fusion 专属的 `topBar` / `compact` 插槽，不再重复公共 prop 列表。
 *
 * - 布局：共用 `ChatConversationView`，`compact` 固定为 true（Fusion 紧凑外壳）。
 * - 顶栏：`ChatTopBar`（density=compact、隐藏右栏开关）+ 多选工具条。
 *
 * 行为、样式、`data-*` 语义与拆分前完全一致——纯结构搬移。
 */

import type { ReactElement } from 'react';
import { ChatTopBar } from '../../../components/chat/session/ChatTopBar.js';
import { SessionTerminalsChip } from '../../../components/chat/terminal/SessionTerminalsChip.js';
import { MultiSelectToolbar } from '../../../components/chat/message/message-multi-select.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';
import {
  copyExportToClipboard,
  downloadExport,
  exportMessages,
} from '../../../components/chat/message/message-export.js';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { ChatTerminalToggle } from '../panels/ChatTerminalToggle.js';
import { useSessionCheckpoint } from '../hooks/use-session-checkpoint.js';
import { ChatConversationView } from '../conversation/ChatConversationView.js';
import type { ChatConversationViewModel } from '../conversation/use-chat-conversation-view-props.js';

export interface FusionChatRegionProps {
  readonly model: ChatConversationViewModel;
}

export function FusionChatRegion({ model }: FusionChatRegionProps): ReactElement {
  const { chrome, ...view } = model;
  const { sessionId, gatewayUrl, token, rightOpen, dialogueMode, permissionMode, messages } = view;
  const checkpoint = useSessionCheckpoint({ gatewayUrl, sessionId, token });
  /**
   * 窄视口（≤1179）下 fusion 侧栏需要一个顶栏入口：
   *
   * - ≤640（紧凑）：侧栏是 `FusionSidebar` 的抽屉，默认收起；
   * - 641–1179：`FusionSidebar` 的 Panel 收起后（`leftSidebarOpen=false`）只剩 64px Rail。
   *
   * `ChatTopBar` 早已备好这个按钮（`title="展开会话列表"`，只在传了 `onToggleSidebar`
   * 时渲染）。classic 布局的 `ClassicChatRegion` 已经接了它，**fusion 一直没接** ——
   * 现场反馈「只有经典布局可以切换会话」正是这个差异（fusion 手机端只剩标题栏那个
   * ☰，而它在部分机型 / 桌面版站点模式下根本不出现）。
   *
   * 桌面档不传：那里 Panel 244px 常驻，多一个开关只会挤占顶栏。
   */
  const isNarrowViewport = useMediaQuery(MEDIA.belowDesktop);
  const leftSidebarOpen = useUIStateStore((s) => s.leftSidebarOpen);
  const toggleLeftSidebar = useUIStateStore((s) => s.toggleLeftSidebar);

  return (
    <ChatConversationView
      {...view}
      compact
      topBar={
        <>
          <ChatTopBar
            dialogueMode={dialogueMode}
            onChangeDialogueMode={chrome.onChangeDialogueMode}
            checkpoint={checkpoint}
            runCodeDisabled={chrome.runCodeDisabled}
            onRunCodeDisabledChange={chrome.onRunCodeDisabledChange}
            onConfirmClarifySwitch={chrome.onConfirmClarifySwitch}
            clarifySwitchPending={chrome.clarifySwitchPending}
            permissionMode={permissionMode}
            density="compact"
            sidebarOpen={isNarrowViewport ? leftSidebarOpen : undefined}
            onToggleSidebar={isNarrowViewport ? toggleLeftSidebar : undefined}
            rightOpen={rightOpen}
            onToggleRightOpen={chrome.onToggleRightOpen}
            hideRightPanelToggle
            terminalsChip={
              sessionId ? (
                <SessionTerminalsChip
                  terminals={chrome.sessionTerminals.terminals}
                  runningCount={chrome.sessionTerminals.runningCount}
                  loading={chrome.sessionTerminals.loading}
                  error={chrome.sessionTerminals.error}
                  pendingKillIds={chrome.sessionTerminals.pendingKillIds}
                  onKillTerminal={chrome.sessionTerminals.killTerminal}
                  onReload={chrome.sessionTerminals.reload}
                  gatewayUrl={gatewayUrl}
                  token={token}
                  sessionId={sessionId}
                  syncing={chrome.sessionTerminals.syncing}
                  lastSyncedAtMs={chrome.sessionTerminals.lastSyncedAtMs}
                />
              ) : null
            }
            quickTerminalToggle={
              sessionId ? (
                <ChatTerminalToggle
                  terminalPanelOpened={chrome.terminalPanelOpened}
                  onToggleTerminalPanel={chrome.onToggleTerminalPanel}
                />
              ) : null
            }
            onOpenCommandPalette={chrome.openCommandPalette}
            bookmarkCount={chrome.bookmarkStore.getSessionBookmarks(sessionId ?? '').length}
            multiSelectActive={chrome.multiSelect.multiSelect.enabled}
            onToggleMultiSelect={() => {
              if (chrome.multiSelect.multiSelect.enabled) {
                chrome.multiSelect.disableMultiSelect();
              } else {
                chrome.multiSelect.enableMultiSelect();
                requestAnimationFrame(() => chrome.multiSelect.selectAll(messages));
              }
            }}
            todoController={chrome.todoController}
            todoDetailsId={chrome.todoDetailsId}
            sessionInfo={
              sessionId
                ? {
                    title: `会话 ${sessionId.slice(0, 8)}`,
                    modelLabel: chrome.activeModelOptionLabel ?? chrome.effectiveModelId,
                    modeLabel: chrome.dialogueModeLabel,
                  }
                : undefined
            }
            sourceBadgeLabel={chrome.sourceBadgeLabel}
            dialogueModeReady={chrome.dialogueModeReady}
            workspaceBinding={chrome.workspaceBinding}
            reviewPanelOpened={chrome.reviewPanelOpened}
            onToggleReviewPanel={chrome.onToggleReviewPanel}
            terminalPanelOpened={chrome.terminalPanelOpened}
            onToggleTerminalPanel={chrome.onToggleTerminalPanel}
          />
          {chrome.multiSelect.multiSelect.enabled && (
            <MultiSelectToolbar
              selectedCount={chrome.multiSelect.selectedCount}
              onCopy={() => {
                const selected = chrome.multiSelect.getSelectedMessages(messages);
                if (selected.length > 0) {
                  void copyExportToClipboard(selected, 'text').then((ok) => {
                    if (ok) toast(`已复制 ${selected.length} 条消息`, 'success');
                  });
                }
              }}
              onExport={() => {
                const selected = chrome.multiSelect.getSelectedMessages(messages);
                if (selected.length > 0) {
                  const content = exportMessages(selected, 'markdown');
                  downloadExport(content, `chat-selected-${Date.now()}.md`, 'text/markdown');
                  toast(`已导出 ${selected.length} 条消息`, 'success');
                }
              }}
              onBookmark={() => {
                const selected = chrome.multiSelect.getSelectedMessages(messages);
                for (const msg of selected) {
                  if (!chrome.bookmarkStore.isBookmarked(msg.id)) {
                    chrome.bookmarkStore.addBookmark({
                      messageId: msg.id,
                      sessionId: sessionId ?? '',
                      content: msg.content.slice(0, 200),
                      role: msg.role,
                    });
                  }
                }
                toast(`已收藏 ${selected.length} 条消息`, 'success');
                chrome.multiSelect.disableMultiSelect();
              }}
              onSelectAll={() => chrome.multiSelect.selectAll(messages)}
              onCancel={() => chrome.multiSelect.disableMultiSelect()}
            />
          )}
        </>
      }
    />
  );
}
