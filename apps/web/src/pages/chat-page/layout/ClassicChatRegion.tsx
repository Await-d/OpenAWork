/**
 * ClassicChatRegion —— classic 分支的 `<ChatConversationView>` 渲染区域。
 *
 * P1 组装层瘦身：本容器消费 `useChatConversationViewProps` 产出的公共
 * `model`，只负责 classic 专属的 `topBar` / `compact` 插槽，不再重复公共 prop 列表。
 *
 * - 布局：共用 `ChatConversationView`，`compact` 固定为 false（经典常规外壳）。
 * - 顶栏：`ChatTopBar`（density=normal、编辑器 / 浏览器入口）+ 多选工具条。
 *
 * 行为、样式、`data-*` 语义与拆分前完全一致——纯结构搬移。
 */

import type { ReactElement } from 'react';
import { useClassicSidebarPresentation } from '../../../components/layout/app-sidebar/use-classic-sidebar-presentation.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { ChatTopBar } from '../../../components/chat/session/ChatTopBar.js';
import { SessionTerminalsChip } from '../../../components/chat/terminal/SessionTerminalsChip.js';
import { QuickTerminalToggle } from '../../../components/chat/terminal/QuickTerminalToggle.js';
import { MultiSelectToolbar } from '../../../components/chat/message/message-multi-select.js';
import {
  copyExportToClipboard,
  downloadExport,
  exportMessages,
} from '../../../components/chat/message/message-export.js';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { ChatConversationView } from '../conversation/ChatConversationView.js';
import { useSessionCheckpoint } from '../hooks/use-session-checkpoint.js';
import type { ChatConversationViewModel } from '../conversation/use-chat-conversation-view-props.js';

export interface ClassicChatRegionProps {
  readonly model: ChatConversationViewModel;
}

export function ClassicChatRegion({ model }: ClassicChatRegionProps): ReactElement {
  /**
   * 窄视口（≤1179）下侧栏是浮层抽屉、默认收起，顶栏必须有一个可见入口 ——
   * 否则用户只能看到 56px 的图标 rail，找不到会话列表（现场反馈：
   * 「只能通过顶部的已打开会话滚动切换，没法看见会话列表」）。
   *
   * `ChatTopBar` 早已备好这个按钮（`title="展开会话列表"`），只是**从未接线**
   * （条件渲染 `{onToggleSidebar && …}`）。桌面档不传：那里侧栏 260px 常驻，
   * 多一个开关只会挤占顶栏。
   */
  const sidebarPresentation = useClassicSidebarPresentation();
  const showSidebarToggle = sidebarPresentation === 'overlay';
  const leftSidebarOpen = useUIStateStore((s) => s.leftSidebarOpen);
  const toggleLeftSidebar = useUIStateStore((s) => s.toggleLeftSidebar);

  const { chrome, ...view } = model;
  const {
    sessionId,
    gatewayUrl,
    token,
    rightOpen,
    dialogueMode,
    permissionMode,
    messages,
    editorMode,
  } = view;
  const checkpoint = useSessionCheckpoint({ gatewayUrl, sessionId, token });

  return (
    <ChatConversationView
      {...view}
      compact={false}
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
            density="normal"
            editorMode={editorMode}
            onToggleEditorMode={chrome.onToggleEditorMode}
            rightOpen={rightOpen}
            onToggleRightOpen={chrome.onToggleRightOpen}
            hideRightPanelToggle={false}
            dialogueModeReady={chrome.dialogueModeReady}
            editorFullScreen={chrome.editorFullScreen}
            onToggleEditorFullScreen={chrome.onToggleEditorFullScreen}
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
                <QuickTerminalToggle
                  open={chrome.quickTerminalOpen}
                  onToggle={chrome.onToggleQuickTerminal}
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
            onOpenBrowser={chrome.onOpenBrowser}
            browserActive={!!chrome.browserPreviewUrl}
            editorPaneTab={chrome.editorPaneTab}
            onActivateCodeTab={chrome.onActivateCodeTab}
            onActivateBrowserTab={chrome.onActivateBrowserTab}
            todoController={chrome.todoController}
            todoDetailsId={chrome.todoDetailsId}
            sourceBadgeLabel={chrome.sourceBadgeLabel}
            workspaceBinding={chrome.workspaceBinding}
            reviewPanelOpened={chrome.reviewPanelOpened}
            onToggleReviewPanel={chrome.onToggleReviewPanel}
            {...(showSidebarToggle
              ? { sidebarOpen: leftSidebarOpen, onToggleSidebar: toggleLeftSidebar }
              : {})}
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
