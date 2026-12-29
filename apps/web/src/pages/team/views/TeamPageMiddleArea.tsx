/**
 * TeamPageV2 中间区（内容列）呈现层。
 *
 * 负责「中间区到底渲染什么」的 JSX 组装：classic 运营条 / 内联卡、对话流尾部
 * 卡片、共享会话覆盖、layer-todo 侧栏、主 tab 面板，以及 ConversationArea 的
 * 各 slot 绑定。状态与派生数据由 useTeamMiddleArea 提供（页面注入），本组件
 * 不读写 storage，也不持有会话级状态。
 */

import { useState, type CSSProperties, type ReactNode } from 'react';
import { insertTextIntoComposer } from '../../../components/chat/misc/browser/browser-clipboard.js';
import { ClassicTeamConversationInlineCards } from '../conversation/ops/ClassicTeamConversationInlineCards.js';
import { ClassicTeamConversationOpsChrome } from '../conversation/ops/ClassicTeamConversationOpsChrome.js';
import { TeamConversationView } from '../conversation/TeamConversationView.js';
import type { MultiLayerViewMode, ViewMode } from '../conversation/extras/TeamViewModeToggle.js';
import type { LayerMessages } from '../conversation/extras/team-layer-messages.js';
import type { AgentTeamsSidebarTeam } from '../runtime/data/team-runtime-types.js';
import type { TeamRuntimeReferenceViewData } from '../runtime/data/team-runtime-reference-types.js';
import type { TeamPageMode } from '../runtime/hooks/use-team-page-state.js';
import { ConversationArea } from '../runtime/shell/controls/ConversationArea.js';
import {
  SmartSuggestionBubble,
  type SuggestionEntry,
} from '../runtime/shell/controls/SmartInputGuide.js';
import { TeamWorkflowCanvasDock } from '../runtime/shell/controls/TeamWorkflowCanvasDock.js';
import { WorkflowCanvasTab } from '../runtime/tabs/canvas/WorkflowCanvasTab.js';
import type { StudioSharedState } from '../runtime/tabs/office/team-studio/shared-state.js';
import { renderMiddleTabContent, type MiddleTabKey } from '../runtime/tabs/MiddleTabRouter.js';
import { getDefaultLeafFor } from '../runtime/tabs/team-page-v2-tabs.js';
import type { TeamRuntimeHandoffContextInput } from '../runtime/tabs/team-runtime-navigation.js';
import type { TeamChangeScope } from '../runtime/data/team-change-access.js';
import type { HandoffEntry, HandoffEvent } from '../../../stores/team/team-events.js';
import type { TeamMiddleAreaState } from '../hooks/use-team-middle-area.js';
import type { TeamEditorOverlayControls } from '../hooks/use-team-editor-overlay.js';
import { IdleHint, TeamSharedConversationPanel } from './team-page-v2-panels.js';
import { TeamPageEditorOverlay } from './TeamPageEditorOverlay.js';
import { ClassicTeamLayerTodoSidePanel } from './workbench/ClassicTeamLayerTodoSidePanel.js';

const NO_HANDOFFS: readonly HandoffEntry[] = [];
const NO_HANDOFF_IDS: readonly string[] = [];

const LEFT_AREA_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
  isolation: 'isolate',
};

export interface TeamPageMiddleAreaProps {
  readonly accessToken: string | null;
  readonly canActOnRuntimeFailures: boolean;
  readonly canCreateWorkspace: boolean;
  readonly canManageSelectedRuntimeTree: boolean;
  readonly changeRevision: number;
  readonly changeScope: TeamChangeScope;
  readonly data: TeamRuntimeReferenceViewData;
  readonly dismissingHandoffIds?: readonly string[];
  readonly editorOverlay: TeamEditorOverlayControls;
  readonly effectiveFocusMode: boolean;
  readonly effectiveMode: TeamPageMode;
  readonly fileTreeWorkspacePath: string | null;
  readonly focusedHandoffId: string | null;
  readonly gatewayUrl: string | null;
  readonly handoffs: Map<string, HandoffEntry>;
  readonly inboundComposerEnabled: boolean;
  readonly isClassicWorkbench: boolean;
  readonly isMobile: boolean;
  readonly middleArea: TeamMiddleAreaState;
  readonly middleTab: MiddleTabKey;
  readonly studioState: StudioSharedState;
  /** 办公全屏浮层是否打开：打开时 3D 视图的对话面板交给全屏实例挂载，避免重复对话流。 */
  readonly officeFullscreenOpen?: boolean;
  readonly onCancelHandoff: (handoffId: string) => void;
  readonly onClearFocusedHandoff: () => void;
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly onMiddleTabChange: (next: MiddleTabKey) => void;
  readonly onOpenBlockingTarget: (event: HandoffEvent) => void;
  readonly onOpenFullscreen: () => void;
  readonly onOpenHandoffContext: (input: TeamRuntimeHandoffContextInput) => void;
  readonly onOpenNewSessionModal: (
    templateId?: string | null,
    workingDirectory?: string | null,
  ) => void;
  readonly onOpenNewWorkspaceModal: () => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onRetryConnection: () => void;
  readonly onSelectAgent: (agentId: string) => void;
  readonly onSelectLayerSession: () => void;
  readonly onSelectTeam: (teamId: string) => void;
  readonly onSubmitMessage: (text: string) => Promise<void>;
  readonly onToggleFocusMode: () => void;
  readonly onWorkspaceChanged: () => void;
  readonly resolvedTeamWorkspaceId: string | null;
  readonly scopedHandoffs: HandoffEntry[];
  readonly selectedAgentId: string;
  readonly selectedTeam: AgentTeamsSidebarTeam | null;
  readonly selectedTeamId: string;
  readonly teamWorkspaceDisplayName: string;
  /** 顶层 TeamTabBar 接管的对话视图切换（主对话 / 分层并排）状态。 */
  readonly conversationViewMode?: ViewMode;
  readonly conversationMultiLayerMode?: MultiLayerViewMode;
  readonly onConversationViewModeChange?: (mode: ViewMode) => void;
  readonly onConversationMultiLayerModeChange?: (mode: MultiLayerViewMode) => void;
  /** 手机端状态横幅 / 子状态栏右侧的运行控制（如暂停全部 / 恢复全部）。 */
  readonly conversationRunStateActions?: ReactNode;
  /** 终端面板（QuickTerminalPanel）：叠在中栏底部，由 TeamPageV2 控制开关。 */
  readonly terminalPanel?: ReactNode;
  readonly topBar: ReactNode;
  /** 空闲态输入建议：由当前工作区内容推导（缺省回退组件内置示例）。 */
  readonly workspaceSuggestions?: readonly SuggestionEntry[];
  readonly workspaceSuggestionsGrounded?: boolean;
  readonly workspaceSuggestionsLoading?: boolean;
}

export function TeamPageMiddleArea({
  accessToken,
  canActOnRuntimeFailures,
  canCreateWorkspace,
  canManageSelectedRuntimeTree,
  changeRevision,
  changeScope,
  data,
  dismissingHandoffIds,
  editorOverlay,
  effectiveFocusMode,
  effectiveMode,
  fileTreeWorkspacePath,
  focusedHandoffId,
  gatewayUrl,
  handoffs,
  inboundComposerEnabled,
  isClassicWorkbench,
  isMobile,
  middleArea,
  middleTab,
  studioState,
  officeFullscreenOpen = false,
  onCancelHandoff,
  onClearFocusedHandoff,
  onDismissFailed,
  onMiddleTabChange,
  onOpenBlockingTarget,
  onOpenFullscreen,
  onOpenHandoffContext,
  onOpenNewSessionModal,
  onOpenNewWorkspaceModal,
  onOpenSession,
  onRetryConnection,
  onSelectAgent,
  onSelectLayerSession,
  onSelectTeam,
  onSubmitMessage,
  onToggleFocusMode,
  onWorkspaceChanged,
  resolvedTeamWorkspaceId,
  scopedHandoffs,
  selectedAgentId,
  selectedTeam,
  selectedTeamId,
  teamWorkspaceDisplayName,
  conversationViewMode,
  conversationMultiLayerMode,
  onConversationViewModeChange,
  onConversationMultiLayerModeChange,
  conversationRunStateActions,
  terminalPanel,
  topBar,
  workspaceSuggestions,
  workspaceSuggestionsGrounded = false,
  workspaceSuggestionsLoading = false,
}: TeamPageMiddleAreaProps) {
  const [layerMessages, setLayerMessages] = useState<LayerMessages[]>([]);
  const handleLayerMessagesChange = (layers: LayerMessages[]) => setLayerMessages(layers);

  const renderTeamMiddleTabPanel = (targetMiddleTab: MiddleTabKey) => (
    <div
      key={`${targetMiddleTab}-${selectedTeamId}`}
      id={`middle-panel-${targetMiddleTab}`}
      role="tabpanel"
      aria-labelledby={`middle-tab-${targetMiddleTab}`}
      className="team-v2-panel-tab-content"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'stretch',
        flex: 1,
        minHeight: 0,
        overflow: 'hidden',
        background: 'var(--bg-base)',
        isolation: 'isolate',
      }}
    >
      {targetMiddleTab === 'workflow-canvas' ? (
        <WorkflowCanvasTab
          scopeSessionId={selectedTeamId || middleArea.conversationReceptionSessionId || null}
          receptionSessionId={middleArea.conversationReceptionSessionId}
          handoffs={scopedHandoffs}
          // 画布是独立视图（对话内联卡与右侧工作台都不会同时出现），classic 工作台下也要
          // 完整展示阻塞诊断；只有共享会话保持只读预览、不暴露诊断输入。
          failedHandoffs={middleArea.isSelectedSharedSession ? NO_HANDOFFS : scopedHandoffs}
          selectedTeam={middleArea.isSelectedSharedSession ? null : selectedTeam}
          layerNodes={middleArea.classicLayerNodes}
          taskLanes={data.taskLanes}
          onRetryFailed={canActOnRuntimeFailures ? middleArea.handleRetryFailed : undefined}
          retrying={middleArea.retryingFailed}
          onDismissFailed={canActOnRuntimeFailures ? onDismissFailed : undefined}
          dismissingHandoffIds={canActOnRuntimeFailures ? dismissingHandoffIds : NO_HANDOFF_IDS}
          composerEnabled={inboundComposerEnabled}
          classicWorkbench={isClassicWorkbench}
          onOpenSession={onOpenSession}
          onBackToConversation={() => onMiddleTabChange('conversation')}
        />
      ) : (
        renderMiddleTabContent({
          middleTab: targetMiddleTab,
          selectedAgentId,
          selectedTeamId,
          selectedTeam,
          focusHandoffId: focusedHandoffId,
          studioState,
          receptionSessionId: middleArea.conversationReceptionSessionId,
          composerEnabled: inboundComposerEnabled,
          classicWorkbench: isClassicWorkbench,
          chatEnabled: !officeFullscreenOpen,
          onOpenSession,
          onSelectTeam,
          onSelectAgent,
          onOpenFullscreen,
          onOpenClarifications: () => onMiddleTabChange('artifacts'),
          onOpenHandoffContext,
          onOpenBlockingTarget,
          onClearFocusedHandoff,
          onSelectLayerSession,
          onCancelHandoff,
          handoffs,
          scopedHandoffs,
          gatewayUrl,
          accessToken,
          activeWorkspaceName: fileTreeWorkspacePath ?? undefined,
          onWorkspaceChanged,
          teamWorkspaceId: resolvedTeamWorkspaceId,
          onUseTemplate: onOpenNewSessionModal,
          fileEditor: editorOverlay.fileEditor,
          onSaveFile: editorOverlay.saveFile,
          changeScope,
          changeRevision,
        })
      )}
    </div>
  );

  // 对话区只保留待处理/决策提示；状态与操作按钮统一在顶部 TeamStatusBar
  const classicOpsChrome = middleArea.classicConversationChromeActive ? (
    <ClassicTeamConversationOpsChrome
      failedHandoffs={middleArea.classicFailedHandoffs}
      pendingClarifications={middleArea.classicPendingClarifications}
      onFocusFail={middleArea.handleClassicFocusFail}
      onFocusClarifications={middleArea.handleClassicFocusWorkbench}
    />
  ) : null;

  const classicInlineCards = middleArea.classicConversationChromeActive ? (
    <ClassicTeamConversationInlineCards
      canActOnRuntimeFailures={canActOnRuntimeFailures}
      failedHandoffs={middleArea.classicFailedHandoffs}
      pendingClarifications={middleArea.classicPendingClarifications}
      runningHandoffs={middleArea.classicRunningHandoffs}
      dismissingHandoffIds={dismissingHandoffIds}
      onDismissFailed={onDismissFailed}
      onRetryFailed={canManageSelectedRuntimeTree ? middleArea.handleRetryFailed : undefined}
      onFocusWorkbench={middleArea.handleClassicFocusWorkbench}
    />
  ) : null;

  /**
   * 工作流画布（非 classic 时含错误诊断）：替代原来堆叠在 composer 上方的
   * TeamDynamicStrip + ErrorDiagnosticsPanel。画布可折叠，失败分组 / 动态时间线
   * 改为画布上方浮层，不再随条目数撑高对话区。
   *
   * classic 模式仍由 ClassicTeamConversationInlineCards 承担失败 / 澄清处置，
   * 因此不向画布传失败诊断输入（只保留动态与节点状态），避免同一失败告警两份。
   */
  const workflowCanvasVisible = middleArea.showErrorDiagnostics || scopedHandoffs.length > 0;
  const workflowCanvasSlot = (
    <TeamWorkflowCanvasDock
      scopeSessionId={selectedTeamId || middleArea.conversationReceptionSessionId || null}
      handoffs={scopedHandoffs}
      failedHandoffs={middleArea.showErrorDiagnostics ? scopedHandoffs : NO_HANDOFFS}
      selectedTeam={middleArea.showErrorDiagnostics ? selectedTeam : null}
      layerNodes={middleArea.classicLayerNodes}
      onRetryFailed={canActOnRuntimeFailures ? middleArea.handleRetryFailed : undefined}
      retrying={middleArea.retryingFailed}
      onDismissFailed={canActOnRuntimeFailures ? onDismissFailed : undefined}
      dismissingHandoffIds={canActOnRuntimeFailures ? dismissingHandoffIds : NO_HANDOFF_IDS}
      onOpenCanvas={() => onMiddleTabChange('workflow-canvas')}
      layerMessages={layerMessages}
    />
  );

  /**
   * 智能输入引导气泡（非 classic）：空闲态提示 / 命令与 @ 引用，建议优先使用
   * 按当前工作区内容推导的结果；固定渲染在滚动区之外、输入框上方
   * （fixedAfterMessages），消息再多也不会随对话流滚走或与输入框脱节。
   */
  const smartSuggestionSlot =
    middleArea.showSmartSuggestion && !workspaceSuggestionsLoading ? (
      <SmartSuggestionBubble
        context={middleArea.suggestionContext}
        failedCount={middleArea.failedTaskCount}
        idleSuggestions={workspaceSuggestions}
        workspaceGrounded={workspaceSuggestionsGrounded}
        // 点击建议应填入当前对话的 composer，而不是写成不会触发执行的团队留言。
        // 复用既有 composer 插入事件桥，让 TeamConversationView 的输入框接管。
        onSelectSuggestion={
          data.canManageSessionEntries
            ? (text) => {
                insertTextIntoComposer(text, 'append');
              }
            : undefined
        }
        onDismiss={() => middleArea.setSuggestionDismissed(true)}
      />
    ) : null;

  /**
   * 对话流尾部的运行反馈区：classic InlineOpsCard 仍跟随消息流
   * （afterMessages，渲染在滚动区内）；工作流画布与智能输入引导走
   * fixedAfterMessages，固定在滚动区外、输入框上方（贴近 composer）。
   */
  const conversationTailCards = classicInlineCards;
  const conversationFixedTailCards = (
    <>
      {workflowCanvasSlot}
      {smartSuggestionSlot}
    </>
  );

  const conversationMessagesOverride = middleArea.isSelectedSharedSession ? (
    <div
      style={{
        width: '100%',
        maxWidth: isClassicWorkbench ? undefined : 1080,
        margin: '0 auto',
        minHeight: 0,
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <TeamSharedConversationPanel
        key={selectedTeamId}
        selectedTeamTitle={selectedTeam?.title ?? null}
        selectedTeamSubtitle={selectedTeam?.subtitle ?? null}
        sharedSession={data.activeSharedSession}
        sharedSessionLoading={data.sharedSessionLoading}
        onOpenReview={() => onMiddleTabChange('review')}
        onOpenShares={() => onMiddleTabChange('shares')}
      />
    </div>
  ) : selectedTeamId && selectedTeamId !== middleArea.conversationReceptionSessionId ? (
    <div
      style={{
        width: '100%',
        maxWidth: isClassicWorkbench ? undefined : 1080,
        margin: '0 auto',
        minHeight: 0,
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <TeamConversationView
        key={selectedTeamId}
        sessionId={selectedTeamId}
        conversationReceptionSessionId={middleArea.conversationReceptionSessionId}
        composerEnabled={inboundComposerEnabled}
        classicWorkbench={isClassicWorkbench}
        compactCurrentState={workflowCanvasVisible}
        viewMode={conversationViewMode}
        multiLayerMode={conversationMultiLayerMode}
        onViewModeChange={onConversationViewModeChange}
        onMultiLayerModeChange={onConversationMultiLayerModeChange}
        hideViewModeToggle={conversationViewMode !== undefined}
        conversationRunStateActions={conversationRunStateActions}
        beforeMessages={classicOpsChrome}
        afterMessages={conversationTailCards}
        fixedAfterMessages={conversationFixedTailCards}
        onOpenSession={onOpenSession}
      />
    </div>
  ) : undefined;

  const workbenchSidePanel = middleArea.showWorkbenchSidePanel ? (
    <ClassicTeamLayerTodoSidePanel
      handoffs={scopedHandoffs}
      layerNodes={middleArea.classicLayerNodes}
      taskLanes={data.taskLanes}
      overviewSlot={renderTeamMiddleTabPanel(getDefaultLeafFor('overview'))}
      metricsSlot={renderTeamMiddleTabPanel(getDefaultLeafFor('metrics'))}
      governanceSlot={renderTeamMiddleTabPanel(getDefaultLeafFor('governance'))}
    />
  ) : undefined;
  // 注意：不得因 classic 布局锁死对话区，否则顶部主 tab / 子 tab 会失效
  const conversationAreaMessagesOverride = middleArea.classicConversationSurface
    ? conversationMessagesOverride
    : renderTeamMiddleTabPanel(middleTab);

  return (
    <section
      className="team-v2-pane team-v2-pane--main"
      style={{ ...LEFT_AREA_STYLE, position: 'relative' }}
    >
      {/* 失败诊断简报已并入工作流画布（fixedAfterMessages，固定在输入框上方、
        不随消息流滚动）；classic 的失败/澄清/重试入口由左侧 ops chrome 与 InlineOpsCard 承载。 */}

      {/* 专注模式切换按钮（classic 用 ChatOpsBar「专注对话」） */}
      {!isClassicWorkbench && !isMobile ? (
        <button
          type="button"
          onClick={onToggleFocusMode}
          title={effectiveFocusMode ? '退出专注模式' : '进入专注模式（收起侧栏）'}
          aria-label={effectiveFocusMode ? '退出专注模式' : '进入专注模式'}
          style={{
            position: 'absolute',
            bottom: 8,
            right: 8,
            zIndex: 10,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 28,
            height: 28,
            borderRadius: 8,
            border: '1px solid color-mix(in srgb, var(--border-default) 40%, transparent)',
            background: 'var(--bg-overlay)',
            color: 'var(--fg-muted)',
            fontSize: 14,
            cursor: 'pointer',
            flexShrink: 0,
            boxShadow: 'var(--shadow-sm)',
            transition: 'background 120ms ease, color 120ms ease',
          }}
        >
          <svg
            aria-hidden="true"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {effectiveFocusMode ? (
              <>
                <path d="M8 3v5H3" />
                <path d="M16 3v5h5" />
                <path d="M8 21v-5H3" />
                <path d="M16 21v-5h5" />
              </>
            ) : (
              <>
                <path d="M3 8V3h5" />
                <path d="M21 8V3h-5" />
                <path d="M3 16v5h5" />
                <path d="M21 16v5h-5" />
              </>
            )}
          </svg>
        </button>
      ) : null}

      {/* 智能输入引导气泡走 fixedAfterMessages（滚动区外、输入框上方），
        不随消息流滚动；classic 由 ops/inline cards 替代，避免双套引导。 */}

      <div
        style={
          editorOverlay.mode === 'split' && editorOverlay.open
            ? {
                flex: 1,
                minHeight: 0,
                display: 'flex',
                flexDirection: 'row',
                overflow: 'hidden',
              }
            : {
                flex: 1,
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                // 必须 overflow:hidden —— 下层 ConversationArea 内部的
                // TeamConversationLayout 返回 fragment，内容直接拍平进本容器。
                // 若不设 overflow，column flex 子项的最小高度会取内容高度，
                // 导致滚动区不收缩、composer 被推出视口且无法滚动。
                overflow: 'hidden',
              }
        }
      >
        <div
          style={
            editorOverlay.mode === 'split' && editorOverlay.open
              ? {
                  flex: 1,
                  minWidth: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                }
              : {
                  flex: 1,
                  minWidth: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                }
          }
        >
          <ConversationArea
            canCreateSession={Boolean(
              data.canManageSessionEntries && data.canCreateSession && resolvedTeamWorkspaceId,
            )}
            canCreateWorkspace={canCreateWorkspace}
            workspaceLabel={selectedTeamId ? teamWorkspaceDisplayName : null}
            onCreateWorkspace={canCreateWorkspace ? onOpenNewWorkspaceModal : undefined}
            onNewSession={data.canManageSessionEntries ? () => onOpenNewSessionModal() : undefined}
            onSelectSuggestion={data.canManageSessionEntries ? onSubmitMessage : undefined}
            onSubmitMessage={data.canManageSessionEntries ? onSubmitMessage : undefined}
            onRetryConnection={onRetryConnection}
            receptionSessionId={selectedTeamId ? middleArea.conversationReceptionSessionId : null}
            receptionComposerEnabled={true}
            classicWorkbench={isClassicWorkbench}
            compactCurrentState={workflowCanvasVisible}
            conversationViewMode={conversationViewMode}
            conversationMultiLayerMode={conversationMultiLayerMode}
            onConversationViewModeChange={onConversationViewModeChange}
            onConversationMultiLayerModeChange={onConversationMultiLayerModeChange}
            hideConversationViewModeToggle={conversationViewMode !== undefined}
            conversationRunStateActions={conversationRunStateActions}
            onOpenSession={onOpenSession}
            conversationBeforeMessages={
              // reception 内嵌路径也挂 classic 运营条；子 session 覆盖路径在 messagesOverride 内已注入
              classicOpsChrome &&
              selectedTeamId &&
              selectedTeamId === middleArea.conversationReceptionSessionId
                ? classicOpsChrome
                : undefined
            }
            conversationAfterMessages={
              selectedTeamId && selectedTeamId === middleArea.conversationReceptionSessionId
                ? conversationTailCards
                : undefined
            }
            onLayerMessagesChange={handleLayerMessagesChange}
            conversationFixedAfterMessages={
              selectedTeamId && selectedTeamId === middleArea.conversationReceptionSessionId
                ? conversationFixedTailCards
                : undefined
            }
            topBar={topBar}
            messagesOverride={conversationAreaMessagesOverride}
            sidePanel={workbenchSidePanel}
            fallbackContent={
              // 对话主 tab：依赖 chat 流自身的视觉，不再额外注入 IdleHint
              // 与 EmptyState（避免在已经有 composer / 接待对话流的页面下方
              // 再堆一段「团队待命中」的 hero 卡）。
              middleTab === 'conversation' ? null : effectiveMode === 'idle' ? (
                <IdleHint />
              ) : effectiveMode === 'paused' ? null : (
                <div
                  style={{
                    fontSize: 12,
                    color: 'var(--fg-muted)',
                    padding: '4px 12px',
                    fontStyle: 'italic',
                  }}
                >
                  暂无更多消息。任务执行中…
                </div>
              )
            }
          />
        </div>

        <TeamPageEditorOverlay controls={editorOverlay} />
      </div>
      {terminalPanel}
    </section>
  );
}
