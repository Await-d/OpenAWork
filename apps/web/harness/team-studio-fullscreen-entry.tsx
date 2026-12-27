/**
 * 临时验收 harness：模拟 TeamPageV2 + TeamPageOfficeScene 的 office tab / 全屏双实例接线，
 * 用于验证共享相机与参数、激活栈、ESC 行为与全屏按钮避让。
 */

import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/styles/theme-tokens.css';
import { OfficeThreeCanvas } from '../src/pages/team/runtime/tabs/office/OfficeThreeCanvas.js';
import { useTeamOfficeScene } from '../src/pages/team/hooks/use-team-office-scene.js';
import type { TeamSessionViewStateControls } from '../src/pages/team/hooks/use-team-session-view-state.js';
import { TeamRuntimeReferenceDataProvider } from '../src/pages/team/runtime/data/team-runtime-reference-context.js';
import { EMPTY_VIEW_DATA } from '../src/pages/team/runtime/data/team-runtime-reference-empty.js';
import type {
  AgentTeamsOfficeAgent,
  AgentTeamsSidebarTeam,
} from '../src/pages/team/runtime/data/team-runtime-types.js';
import { useLayerStore } from '../src/stores/team/team-events.js';

const BASE_AGENTS: AgentTeamsOfficeAgent[] = [
  {
    id: 'agent-lead',
    label: '[L] 负责人',
    status: 'discussing',
    accent: 'var(--warning)',
    crown: true,
    note: '待处理 2 个审批',
    x: 73,
    y: 59,
  },
  {
    id: 'agent-research',
    label: '研究员A',
    status: 'working',
    accent: 'var(--accent)',
    note: '推进 3 个进行中任务',
    x: 80,
    y: 63,
  },
  {
    id: 'agent-exec',
    label: '执行者',
    status: 'working',
    accent: 'var(--complement)',
    note: '待回答 1 个问题',
    extraNote: '阻塞 1 项',
    x: 85,
    y: 66,
  },
  {
    id: 'agent-critic',
    label: '批评者',
    status: 'resting',
    accent: 'var(--danger)',
    note: '待回答 0 个问题',
    x: 76,
    y: 69,
  },
];

const FS_ROSTER = [
  {
    id: 'pm1-product-planner',
    layer: 'pm1',
    specialty: 'product-planning',
    displayName: '产品规划师',
    personaKey: 'pm1:product-planning',
  },
  {
    id: 'pm1-task-planner',
    layer: 'pm1',
    specialty: 'task-planning',
    displayName: '任务拆解师',
    personaKey: 'pm1:task-planning',
  },
  {
    id: 'pm2-dispatcher',
    layer: 'pm2',
    specialty: 'dispatch',
    displayName: '调度派发官',
    personaKey: 'pm2:dispatch',
  },
  {
    id: 'executor-frontend',
    layer: 'executor',
    specialty: 'frontend',
    displayName: '前端开发者',
    personaKey: 'executor:frontend',
  },
  {
    id: 'executor-backend',
    layer: 'executor',
    specialty: 'backend',
    displayName: '后端开发者',
    personaKey: 'executor:backend',
  },
  {
    id: 'reviewer-code',
    layer: 'reviewer',
    specialty: 'code-review',
    displayName: '代码评审员',
    personaKey: 'reviewer:code-review',
  },
];

declare global {
  interface Window {
    __fsHarness?: {
      openFullscreen: () => void;
      closeFullscreen: () => void;
      setSelected: (id: string) => void;
    };
  }
}

function Harness() {
  const [fullscreen, setFullscreen] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState('agent-lead');
  const [agents] = useState(BASE_AGENTS);
  const runtimeStatus: AgentTeamsSidebarTeam['status'] = 'running';
  // 用真实 useTeamOfficeScene 接线：全屏开关 + ESC 退出 + 共享相机/参数状态。
  const viewState = {
    showOfficeFullscreen: fullscreen,
    setShowOfficeFullscreen: setFullscreen,
  } as unknown as TeamSessionViewStateControls;
  const officeScene = useTeamOfficeScene({ viewState });
  const { studioState } = officeScene;

  window.__fsHarness = {
    openFullscreen: () => setFullscreen(true),
    closeFullscreen: () => setFullscreen(false),
    setSelected: setSelectedAgentId,
  };

  const data = {
    ...EMPTY_VIEW_DATA,
    sessions: [
      {
        id: 'reception-1',
        metadataJson: JSON.stringify({ teamDefinition: { memberSlots: FS_ROSTER } }),
        parentSessionId: null,
        roleLayer: 'reception',
        stateStatus: 'running',
        title: '主会话',
        updatedAt: '2026-12-25T00:00:00.000Z',
        workspacePath: null,
      },
    ],
    officeAgents: agents,
    metricCards: [
      { icon: 'members', label: '成员', value: '4' },
      { icon: 'tasks', label: '任务', value: '3/8' },
      { icon: 'conversation', label: '汇报', value: '12' },
    ],
    footerStats: [
      { label: '总', value: '6' },
      { label: '运行', value: '3' },
      { label: '等待', value: '2' },
      { label: '异常', value: '0' },
    ],
    activityStats: { read: 7, tool_use: 9, write: 3 },
    topSummary: {
      title: 'Atlas 团队工作空间',
      memberCount: '4 成员',
      onlineCount: '3 在线',
      status: '运行中',
      description: '验收夹具',
    },
  };

  const sharedProps = {
    selectedAgentId,
    runtimeStatus,
    selectedSessionTitle: '共享会话 A · 3D 协作空间',
    onSelectAgent: setSelectedAgentId,
    studioState,
    receptionSessionId: 'reception-1',
    composerEnabled: true,
    onOpenSession: () => undefined,
  };

  return (
    <div style={{ width: '100vw', height: '100vh', padding: 12, boxSizing: 'border-box' }}>
      <TeamRuntimeReferenceDataProvider value={data}>
        <div
          className="team-office-tab"
          style={{ position: 'relative', width: '100%', height: '100%' }}
        >
          <OfficeThreeCanvas {...sharedProps} chatEnabled={!officeScene.showOfficeFullscreen} />
          <button
            type="button"
            className="team-v2-control team-v2-control--surface"
            onClick={() => setFullscreen(true)}
            aria-label="全屏 3D 办公场景"
            title="全屏（ESC 关闭）"
            style={{
              position: 'absolute',
              top: 12,
              right: 12,
              padding: '8px 12px',
              borderRadius: 8,
              border: '1px solid rgba(40,74,116,0.3)',
              fontSize: 11,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <span aria-hidden>⛶</span>
            <span>全屏</span>
          </button>
        </div>
        {officeScene.showOfficeFullscreen ? (
          <div
            className="team-v2-fullscreen-shell"
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 100,
              display: 'flex',
              flexDirection: 'column',
              background: '#f4f8fd',
            }}
            role="dialog"
            aria-label="3D 全屏视图"
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                padding: '8px 16px',
                borderBottom: '1px solid rgba(40,74,116,0.2)',
                flexShrink: 0,
              }}
            >
              <button
                type="button"
                className="team-v2-control team-v2-control--surface"
                onClick={officeScene.exitOfficeFullscreen}
                aria-label="关闭全屏"
                style={{
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: '1px solid rgba(40,74,116,0.3)',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                ESC 关闭
              </button>
            </div>
            <div style={{ flex: 1, minHeight: 0, padding: '0 12px 12px' }}>
              <OfficeThreeCanvas {...sharedProps} fullscreen />
            </div>
          </div>
        ) : null}
      </TeamRuntimeReferenceDataProvider>
    </div>
  );
}

{
  const harnessParams = new URLSearchParams(window.location.search);
  document.documentElement.dataset.theme = harnessParams.get('theme') ?? 'aurora';
  document.documentElement.dataset.mode = harnessParams.get('mode') ?? 'light';
}

useLayerStore.getState().replaceAll([
  {
    sessionId: 'sess-pm1-1',
    roleLayer: 'pm1',
    parentSessionId: 'reception-1',
    state: 'running',
    personaKey: 'pm1:product-planning',
    displayName: '产品规划师',
    title: '拆解迭代目标与验收标准',
  },
  {
    sessionId: 'sess-exec-1',
    roleLayer: 'executor',
    parentSessionId: 'reception-1',
    state: 'running',
    personaKey: 'executor:frontend',
    displayName: '前端开发者',
    title: '实现 3D 部门圆桌视图',
  },
  {
    sessionId: 'sess-exec-2',
    roleLayer: 'executor',
    parentSessionId: 'reception-1',
    state: 'pending',
    personaKey: 'executor:backend',
    displayName: '后端开发者',
    title: '补齐部门成员数据接口',
  },
  {
    sessionId: 'sess-rev-1',
    roleLayer: 'reviewer',
    parentSessionId: 'reception-1',
    state: 'claimed',
    personaKey: 'reviewer:code-review',
    displayName: '代码评审员',
    title: '复核渲染管线与性能',
  },
]);

const container = document.getElementById('root');
if (container) createRoot(container).render(<Harness />);
