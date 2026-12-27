/**
 * 260516-team-page-v2 · T-13 · MiddleTabRouter
 *
 * 把 TeamPageV2 中间区的 tab 内容路由独立出来，避免 TeamPageV2 主文件
 * 在 tab 数量增长时变得难以维护。
 *
 * 实现策略：
 *   - 已有完整组件的 tab：直接复用（office、dashboard、conversation 等）
 *   - 占位 tab：使用 TabPlaceholder，标注数据源、计划项与状态
 *
 * 后续每个占位 tab 完工时，只需在此文件替换对应分支即可，无需改动
 * TeamPageV2 主体。
 */

import { type ReactNode, useCallback, useMemo } from 'react';
import { createWorkspaceClient, type WorkspaceFileReadOptions } from '@openAwork/web-client';
import { WorkspaceFileTreePanel } from '../../../../components/layout/sidebar/WorkspaceFileTreePanel.js';
import { EditorBrowserWorkspace } from '../../../../components/file-editor/EditorBrowserWorkspace.js';
import type { FileTreeNode } from '../../../../components/common/modal/WorkspacePickerModal.js';
import type { OpenFile, RevealTarget } from '../../../../hooks/editor/useFileEditor.js';
import type { StudioSharedState } from './office/team-studio/shared-state.js';
import type { AgentTeamsSidebarTeam } from '../data/team-runtime-types.js';
import type { HandoffEntry, HandoffEvent } from '../../../../stores/team/team-events.js';
import { OfficeThreeCanvas } from './office/OfficeThreeCanvas.js';
import { OverviewTab } from './overview/OverviewTab.js';
import { MessagesMergedTab } from './conversation/MessagesMergedTab.js';
import { SharedSessionFlowView } from './conversation/shared-session-flow-view.js';
import { SharedSessionLayeredView } from './conversation/shared-session-layered-view.js';
import { TeamArtifactSection } from './tasks/TeamArtifactSection.js';
import { TasksTab } from './tasks/TasksTab.js';
import { ReviewMergedTab } from './tasks/ReviewMergedTab.js';
import { ReviewTab } from './tasks/ReviewTab.js';
import { TeamRuntimeSettingsPanel } from './governance/team-runtime-settings-panel.js';
import { TabPlaceholder } from './TabPlaceholder.js';
import { TabContainer } from './TabContainer.js';
import { LayeredConversationView } from './conversation/LayeredConversationView.js';
import { LayerFlowView } from './conversation/LayerFlowView.js';
import { TimingView } from './metrics/TimingView.js';
import { HealthView } from './overview/HealthView.js';
import { WorkspaceKnowledgeGraphView } from './overview/WorkspaceKnowledgeGraphView.js';
import { AuditView } from './governance/AuditView.js';
import { SharesView } from './governance/SharesView.js';
import { TemplatesTab } from './governance/TemplatesTab.js';
import { UsageView } from './metrics/UsageView.js';
import { TeamInitSummaryPanel } from './overview/TeamInitSummaryPanel.js';
import { SharedSessionGraphView } from './overview/SharedSessionGraphView.js';
import { SharedSessionInitView } from './overview/SharedSessionInitView.js';
import type { TeamRuntimeHandoffContextInput } from './team-runtime-navigation.js';
import type { TeamChangeScope } from '../data/team-change-access.js';
import { TeamFileChangesTab } from './files/TeamFileChangesTab.js';
import { TeamSourceControlTab } from './files/TeamSourceControlTab.js';

function ignoreTemplateUse(): void {
  return undefined;
}

export type MiddleTabKey =
  | 'office'
  | 'dashboard'
  | 'graph'
  | 'health'
  | 'conversation'
  | 'workflow-canvas'
  | 'flow'
  | 'layered'
  | 'messages'
  | 'artifacts'
  | 'taskboard'
  | 'review'
  | 'timing'
  | 'usage'
  | 'tools'
  | 'templates'
  | 'shares'
  | 'audit'
  | 'settings'
  | 'init'
  | 'files'
  | 'file-changes'
  | 'source-control';

export interface MiddleTabRenderArgs {
  middleTab: MiddleTabKey;
  selectedAgentId: string;
  selectedTeamId: string;
  selectedTeam: AgentTeamsSidebarTeam | null;
  focusHandoffId?: string | null;
  studioState: StudioSharedState;
  /** 团队主会话（接待层）id；office tab 的 3D 视图对话面板复用该会话。 */
  receptionSessionId?: string | null;
  /** 3D 视图对话面板是否允许发送消息（与画布视图同源）。 */
  composerEnabled?: boolean;
  classicWorkbench?: boolean;
  /** 全屏浮层打开时为 false，避免 office tab 与全屏同时挂载两份对话流。 */
  chatEnabled?: boolean;
  onOpenSession?: (sessionId: string) => void;
  onSelectTeam: (id: string) => void;
  onSelectAgent: (id: string) => void;
  onOpenFullscreen: () => void;
  onOpenClarifications: () => void;
  onOpenHandoffContext: (input: TeamRuntimeHandoffContextInput) => void;
  onOpenBlockingTarget: (event: HandoffEvent) => void;
  onClearFocusedHandoff: () => void;
  onSelectLayerSession: () => void;
  onCancelHandoff: (handoffId: string) => void;
  onUseTemplate?: (templateId: string) => void;
  handoffs: Map<string, HandoffEntry>;
  /** 当前选中会话作用域内的实时 handoff 快照（任务 / 产物 / 评审 tab 的失败摘要用）。 */
  scopedHandoffs?: readonly HandoffEntry[];
  gatewayUrl: string | null;
  accessToken: string | null;
  activeWorkspaceName: string | undefined;
  onWorkspaceChanged?: () => void;
  teamWorkspaceId: string | null;
  /** File editor state (shared with the overlay editor — reused by 'files' tab). */
  fileEditor?: {
    openFiles: OpenFile[];
    activeFile: OpenFile | null;
    activeFilePath: string | null;
    isDirty: (path: string) => boolean;
    saveError: string | null;
    openFile: (path: string) => Promise<void>;
    setActiveFilePath: (path: string | null) => void;
    closeFile: (path: string) => void;
    updateContent: (path: string, content: string) => void;
    reorderFiles?: (fromIndex: number, toIndex: number) => void;
    revealTarget?: RevealTarget | null;
    clearRevealTarget?: () => void;
  };
  /** Save handler for the 'files' tab inline editor. */
  onSaveFile?: (path: string) => Promise<void>;
  /** 文件变更 / 源代码 tab 的作用域（owner / shared）。 */
  changeScope: TeamChangeScope;
  /** 文件变更 tab 的外部刷新信号（见 useTeamReviewRevision）。 */
  changeRevision: number;
}

export function renderMiddleTabContent(args: MiddleTabRenderArgs): ReactNode {
  const {
    middleTab,
    selectedAgentId,
    selectedTeamId,
    selectedTeam,
    focusHandoffId,
    studioState,
    receptionSessionId,
    composerEnabled,
    classicWorkbench,
    chatEnabled,
    onOpenSession,
    onSelectTeam,
    onSelectAgent,
    onOpenFullscreen,
    onOpenClarifications,
    onOpenHandoffContext,
    onOpenBlockingTarget,
    onClearFocusedHandoff,
    onSelectLayerSession,
    onCancelHandoff,
    onUseTemplate,
    handoffs,
    scopedHandoffs,
    gatewayUrl,
    accessToken,
    activeWorkspaceName,
    onWorkspaceChanged,
    teamWorkspaceId,
    fileEditor,
    onSaveFile,
    changeScope,
    changeRevision,
  } = args;

  const runtimeSelectedSessionId =
    selectedTeam && selectedTeam.isSharedSession ? null : selectedTeamId || null;
  const runtimeSelectedSessionTitle =
    runtimeSelectedSessionId && selectedTeam ? selectedTeam.title : null;
  const selectedSharedSession = selectedTeam?.isSharedSession === true;

  switch (middleTab) {
    case 'office':
      return (
        <div
          className="team-office-tab"
          style={{
            flex: 1,
            minHeight: 0,
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <OfficeThreeCanvas
            selectedAgentId={selectedAgentId}
            runtimeStatus={selectedTeam?.status ?? null}
            selectedSessionTitle={selectedTeam?.title ?? null}
            onSelectAgent={onSelectAgent}
            studioState={studioState}
            receptionSessionId={receptionSessionId ?? null}
            composerEnabled={composerEnabled ?? false}
            classicWorkbench={classicWorkbench ?? false}
            chatEnabled={chatEnabled ?? true}
            onOpenSession={onOpenSession}
          />
          <button
            type="button"
            className="team-v2-control team-v2-control--surface"
            onClick={onOpenFullscreen}
            aria-label="全屏 3D 办公场景"
            title="全屏（ESC 关闭）"
            style={{
              position: 'absolute',
              top: 12,
              right: 12,
              padding: '8px 12px',
              borderRadius: 8,
              border: '1px solid color-mix(in srgb, var(--border-default) 60%, transparent)',
              color: 'var(--fg-strong)',
              fontSize: 11,
              fontWeight: 700,
              cursor: 'pointer',
              backdropFilter: 'blur(6px)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <span aria-hidden>⛶</span>
            <span>全屏</span>
          </button>
        </div>
      );

    // ─── A. 概览 ────────────────────────────────────────────────────
    case 'dashboard':
      return <OverviewTab selectedTeam={selectedTeam} />;

    case 'graph':
      if (selectedSharedSession && selectedTeam) {
        return (
          <TabContainer
            title="知识图谱"
            subtitle="共享会话展示共享来源、快照、输出和待处理项之间的关系。"
          >
            <SharedSessionGraphView selectedTeam={selectedTeam} />
          </TabContainer>
        );
      }
      return (
        <WorkspaceKnowledgeGraphView
          activeWorkspaceName={activeWorkspaceName}
          teamWorkspaceId={teamWorkspaceId}
        />
      );

    case 'health':
      return (
        <HealthView
          onCancelHandoff={onCancelHandoff}
          onOpenHandoffContext={onOpenHandoffContext}
          selectedSessionId={selectedSharedSession ? selectedTeamId : runtimeSelectedSessionId}
          selectedSessionIsShared={selectedSharedSession}
          selectedSessionTitle={
            selectedSharedSession ? (selectedTeam?.title ?? null) : runtimeSelectedSessionTitle
          }
        />
      );

    // ─── B. 通讯 ────────────────────────────────────────────────────
    case 'flow':
      if (selectedSharedSession && selectedTeam) {
        return <SharedSessionFlowView selectedTeam={selectedTeam} />;
      }
      return <LayerFlowView selectedTeam={selectedTeam} />;

    case 'layered':
      if (selectedSharedSession && selectedTeam) {
        return <SharedSessionLayeredView selectedTeam={selectedTeam} />;
      }
      return (
        <LayeredConversationView
          onSelectSessionDrawer={onSelectLayerSession}
          selectedTeam={selectedTeam}
        />
      );

    case 'messages':
      return (
        <MessagesMergedTab
          onOpenBlockingTarget={onOpenBlockingTarget}
          onOpenClarifications={onOpenClarifications}
          selectedTeam={selectedTeam}
        />
      );

    // ─── C. 任务 / 产物 ─────────────────────────────────────────────
    // 「任务与产物」单一视图：内含会话树 + 澄清 + 任务看板 + 派发包 + 产物链。
    case 'artifacts':
      return (
        <TeamArtifactSection
          focusHandoffId={focusHandoffId}
          onClearFocus={onClearFocusedHandoff}
          selectedTeamId={selectedTeamId}
          handoffs={handoffs}
          scopedHandoffs={scopedHandoffs}
          onCancelHandoff={onCancelHandoff}
        />
      );

    // ─── C-2. 任务看板 ─────────────────────────────────────────────
    // 完整任务列表：待办 / 进行中 / 待评审三列看板，展示所有已完成与未完成任务。
    case 'taskboard':
      return <TasksTab selectedTeam={selectedTeam} failedHandoffs={scopedHandoffs} />;

    case 'review':
      if (selectedSharedSession) {
        return <ReviewTab selectedTeam={selectedTeam} />;
      }
      return (
        <ReviewMergedTab
          focusHandoffId={focusHandoffId}
          onClearFocus={onClearFocusedHandoff}
          selectedTeam={selectedTeam}
          selectedTeamId={runtimeSelectedSessionId ?? ''}
          scopedHandoffs={scopedHandoffs}
        />
      );

    // ─── D. 度量 ────────────────────────────────────────────────────
    case 'timing':
      return (
        <TimingView
          selectedSessionId={selectedSharedSession ? selectedTeamId : runtimeSelectedSessionId}
          selectedSessionIsShared={selectedSharedSession}
          selectedSessionTitle={
            selectedSharedSession ? (selectedTeam?.title ?? null) : runtimeSelectedSessionTitle
          }
        />
      );

    case 'usage':
      return (
        <UsageView
          selectedSessionId={selectedSharedSession ? selectedTeamId : runtimeSelectedSessionId}
          selectedSessionIsShared={selectedSharedSession}
          selectedSessionTitle={
            selectedSharedSession ? (selectedTeam?.title ?? null) : runtimeSelectedSessionTitle
          }
        />
      );

    case 'tools':
      return (
        <UsageView
          initialMode="tools"
          selectedSessionId={selectedSharedSession ? selectedTeamId : runtimeSelectedSessionId}
          selectedSessionIsShared={selectedSharedSession}
          selectedSessionTitle={
            selectedSharedSession ? (selectedTeam?.title ?? null) : runtimeSelectedSessionTitle
          }
        />
      );

    // ─── E. 配置 / 治理 ─────────────────────────────────────────────
    case 'templates':
      return <TemplatesTab onUseTemplate={onUseTemplate ?? ignoreTemplateUse} />;

    case 'shares':
      return <SharesView />;

    case 'audit':
      return (
        <AuditView
          selectedSessionId={selectedSharedSession ? selectedTeamId : runtimeSelectedSessionId}
          selectedSessionTitle={
            selectedSharedSession ? (selectedTeam?.title ?? null) : runtimeSelectedSessionTitle
          }
        />
      );

    case 'init':
      if (selectedSharedSession && selectedTeam) {
        return (
          <TabContainer
            title="初始化"
            subtitle="共享会话没有本地 teamInit，展示共享接入摘要与当前已知上下文。"
          >
            <SharedSessionInitView selectedTeam={selectedTeam} />
          </TabContainer>
        );
      }
      return (
        <TabContainer
          title="初始化"
          subtitle="团队对当前会话项目的前置认知：结构 / 记忆 / 架构理解 / 各层工具绑定"
          maxWidth={1080}
        >
          <TeamInitSummaryPanel sessionId={runtimeSelectedSessionId} variant="full" />
        </TabContainer>
      );

    case 'settings':
      if (!gatewayUrl) {
        return (
          <TabContainer title="设置" subtitle="团队宪法 / 用户记忆 / 角色 SOUL">
            <TabPlaceholder
              emoji="🔌"
              title="未连接到网关"
              subtitle="设置面板需要先连接到 Agent Gateway。"
              status="data-pending"
              dataSource="useAuthStore.gatewayUrl"
            />
          </TabContainer>
        );
      }
      return (
        <TabContainer title="设置" subtitle="团队宪法 / 用户记忆 / 角色 SOUL">
          <TeamRuntimeSettingsPanel
            gatewayUrl={gatewayUrl}
            accessToken={accessToken}
            onWorkspaceChanged={onWorkspaceChanged}
            teamWorkspaceId={teamWorkspaceId}
          />
        </TabContainer>
      );

    // ─── F. 文件浏览 ────────────────────────────────────────────────
    case 'files':
      return (
        <FilesTabContent
          gatewayUrl={gatewayUrl}
          accessToken={accessToken}
          selectedTeamId={selectedTeamId}
          workspacePath={activeWorkspaceName ?? null}
          fileEditor={fileEditor}
          onSaveFile={onSaveFile}
        />
      );

    case 'file-changes':
      return (
        <TeamFileChangesTab
          gatewayUrl={gatewayUrl}
          token={accessToken}
          scope={changeScope}
          revision={changeRevision}
        />
      );

    case 'source-control':
      return (
        <TeamSourceControlTab gatewayUrl={gatewayUrl} token={accessToken} scope={changeScope} />
      );

    case 'conversation':
      // 「对话」tab 由 TeamPageV2 直接处理（messagesOverride 走 TeamConversationView 分支）。
      // 这里返回 null 仅用于 TS 穷尽检查，正常路径不会进入。
      return null;

    case 'workflow-canvas':
      // 「画布」主 tab 由 TeamPageMiddleArea 直接装配（需要 handoff / 会话 / 任务看板
      // 等 runtime 数据，且右侧要内嵌 TeamConversationView），这里仅用于穷尽检查。
      return null;

    default: {
      const _exhaustive: never = middleTab;
      return _exhaustive;
    }
  }
}

// ─── Files tab: 左侧文件树 + 右侧编辑器（与 chat 页同款布局） ────────────

function FilesTabContent({
  gatewayUrl,
  accessToken,
  selectedTeamId,
  workspacePath,
  fileEditor,
  onSaveFile,
}: {
  gatewayUrl: string | null;
  accessToken: string | null;
  selectedTeamId: string;
  workspacePath: string | null;
  fileEditor?: {
    openFiles: OpenFile[];
    activeFile: OpenFile | null;
    activeFilePath: string | null;
    isDirty: (path: string) => boolean;
    saveError: string | null;
    openFile: (path: string) => Promise<void>;
    setActiveFilePath: (path: string | null) => void;
    closeFile: (path: string) => void;
    updateContent: (path: string, content: string) => void;
    reorderFiles?: (fromIndex: number, toIndex: number) => void;
    revealTarget?: RevealTarget | null;
    clearRevealTarget?: () => void;
  };
  onSaveFile?: (path: string) => Promise<void>;
}) {
  const workspaceClient = useMemo(
    () => (gatewayUrl ? createWorkspaceClient(gatewayUrl) : null),
    [gatewayUrl],
  );

  const fetchTree = useCallback(
    async (
      path: string,
      depth?: number,
      readOptions?: WorkspaceFileReadOptions,
    ): Promise<FileTreeNode[]> => {
      if (!workspaceClient || !accessToken) return [];
      const result = await workspaceClient.fetchTreeResult(accessToken, path, {
        depth: depth ?? 1,
        // 透传 SSH 读取身份：缺失时网关会判为 `local` 并用网关本机 fs 读同名
        // 路径，远端工作区下就会渲染出本机目录。
        ...(readOptions ?? {}),
      });
      if (!result.ok) {
        throw new Error(result.errorMessage ?? '读取文件树失败');
      }
      return result.nodes;
    },
    [accessToken, workspaceClient],
  );

  if (!gatewayUrl || !accessToken || !fileEditor || !onSaveFile) {
    return (
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--fg-muted)',
          fontSize: 12,
        }}
      >
        {!gatewayUrl || !accessToken ? '未连接到网关，无法浏览文件。' : '编辑器未就绪。'}
      </div>
    );
  }

  return (
    <EditorBrowserWorkspace
      fileEditor={fileEditor}
      saving={false}
      handleSaveFile={onSaveFile}
      workspacePath={workspacePath}
      fileTree={
        <WorkspaceFileTreePanel
          workspacePath={workspacePath}
          sessionId={selectedTeamId || null}
          onOpenFile={(path) => void fileEditor.openFile(path)}
          fetchTree={fetchTree}
          active
          variant="embedded"
          style={{
            flex: 1,
            minHeight: 0,
            background: 'var(--bg-surface)',
            overflow: 'hidden',
          }}
        />
      }
    />
  );
}
