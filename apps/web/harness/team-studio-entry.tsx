/**
 * 临时验收 harness：用真实 OfficeThreeCanvas + 生产数据 provider 夹具在 Chromium 中验证
 * 3D 渲染、部门圆桌、团队编制（AI 创建的角色名称）、选中联动与渲染实验室。
 */

import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/styles/theme-tokens.css';
import { OfficeThreeCanvas } from '../src/pages/team/runtime/tabs/office/OfficeThreeCanvas.js';
import { TeamRuntimeReferenceDataProvider } from '../src/pages/team/runtime/data/team-runtime-reference-context.js';
import { EMPTY_VIEW_DATA } from '../src/pages/team/runtime/data/team-runtime-reference-empty.js';
import type {
  AgentTeamsOfficeAgent,
  AgentTeamsSidebarTeam,
  AgentTeamsTaskLane,
} from '../src/pages/team/runtime/data/team-runtime-types.js';
import { useLayerStore, type LayerNode } from '../src/stores/team/team-events.js';
import type { StudioRosterSlotLike } from '../src/pages/team/runtime/tabs/office/team-studio/types.js';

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

/** 团队编制（AI 创建的角色与名称）：与根会话 metadata.teamDefinition.memberSlots 同构。 */
const BASE_ROSTER: StudioRosterSlotLike[] = [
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
    id: 'pm2-tech-lead',
    layer: 'pm2',
    specialty: 'tech-lead',
    displayName: '技术负责人',
    personaKey: 'pm2:tech-lead',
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
    id: 'executor-scene',
    layer: 'executor',
    specialty: 'custom',
    displayName: '3D 视觉体验官',
    personaKey: 'executor:scene-experience',
  },
  {
    id: 'reviewer-code',
    layer: 'reviewer',
    specialty: 'code-review',
    displayName: '代码评审员',
    personaKey: 'reviewer:code-review',
  },
  {
    id: 'reviewer-quality',
    layer: 'reviewer',
    specialty: 'quality',
    displayName: '质量评审员',
    personaKey: 'reviewer:quality',
  },
];

const BASE_TASK_LANES: AgentTeamsTaskLane[] = [
  {
    id: 'todo',
    title: '待办',
    cards: [
      {
        id: 'task-1',
        title: '补齐异常场景与回归用例',
        description: '覆盖失败 / 暂停 / 空数据回退。',
        assignee: '质量评审员',
        assigneeAccent: '#3f9fe8',
        priority: 'medium',
        tags: ['测试'],
      },
      {
        id: 'task-2',
        title: '整理交付说明与验收清单',
        description: '同步到白板与任务面板。',
        assignee: '产品规划师',
        assigneeAccent: '#8f7ff0',
        priority: 'low',
        tags: ['文档'],
      },
    ],
  },
  {
    id: 'doing',
    title: '进行中',
    cards: [
      {
        id: 'task-3',
        title: '实现 3D 部门圆桌视图',
        description: '四个层级部门圆桌与中央数据舞台。',
        assignee: '前端开发者',
        assigneeAccent: '#2fae8a',
        priority: 'high',
        tags: ['推进中'],
      },
      {
        id: 'task-4',
        title: '补齐部门成员数据接口',
        description: '层级节点与编制槽位合并。',
        assignee: '后端开发者',
        assigneeAccent: '#2fae8a',
        priority: 'high',
        tags: ['推进中'],
      },
      {
        id: 'task-5',
        title: '打磨部门圆桌视觉与动效',
        description: '工作 / 讨论 / 休息状态表现。',
        assignee: '3D 视觉体验官',
        assigneeAccent: '#2fae8a',
        priority: 'medium',
        tags: ['推进中'],
      },
    ],
  },
  {
    id: 'review',
    title: '待评审',
    cards: [
      {
        id: 'task-6',
        title: '复核渲染管线与性能',
        description: '确认后处理参数与画质档位。',
        assignee: '代码评审员',
        assigneeAccent: '#3f9fe8',
        priority: 'high',
        tags: ['待评审'],
      },
    ],
  },
];

const BASE_LAYER_NODES: LayerNode[] = [
  {
    sessionId: 'sess-pm1-1',
    roleLayer: 'pm1',
    parentSessionId: 'reception-1',
    state: 'running',
    personaKey: 'pm1:product-planning',
    displayName: '产品规划师',
    title: '拆解迭代目标与验收标准',
    substate: 'drafting_plan',
  },
  {
    sessionId: 'sess-pm1-2',
    roleLayer: 'pm1',
    parentSessionId: 'reception-1',
    state: 'pending',
    personaKey: 'pm1:task-planning',
    displayName: '任务拆解师',
    title: '梳理任务清单与依赖',
    substate: 'drafting_tasks',
  },
  {
    sessionId: 'sess-pm2-1',
    roleLayer: 'pm2',
    parentSessionId: 'reception-1',
    state: 'claimed',
    personaKey: 'pm2:dispatch',
    displayName: '调度派发官',
    title: '分派 3 个进行中任务',
    substate: 'dispatching',
  },
  {
    sessionId: 'sess-exec-1',
    roleLayer: 'executor',
    parentSessionId: 'reception-1',
    state: 'running',
    personaKey: 'executor:frontend',
    displayName: '前端开发者',
    title: '实现 3D 部门圆桌视图',
    substate: 'implementing',
  },
  {
    sessionId: 'sess-exec-2',
    roleLayer: 'executor',
    parentSessionId: 'reception-1',
    state: 'running',
    personaKey: 'executor:backend',
    displayName: '后端开发者',
    title: '补齐部门成员数据接口',
    substate: 'testing',
  },
  {
    sessionId: 'sess-exec-3',
    roleLayer: 'executor',
    parentSessionId: 'reception-1',
    state: 'running',
    personaKey: 'executor:scene-experience',
    displayName: '3D 视觉体验官',
    title: '打磨部门圆桌视觉与动效',
    substate: 'implementing',
  },
  {
    sessionId: 'sess-rev-1',
    roleLayer: 'reviewer',
    parentSessionId: 'reception-1',
    state: 'running',
    personaKey: 'reviewer:code-review',
    displayName: '代码评审员',
    title: '复核渲染管线与性能',
    substate: 'testing',
  },
];

interface HarnessApi {
  setSelected: (id: string) => void;
  setRuntimeStatus: (status: AgentTeamsSidebarTeam['status']) => void;
  setSessionTitle: (title: string) => void;
  setStatuses: (statuses: Array<AgentTeamsOfficeAgent['status']>) => void;
  setAgents: (agents: AgentTeamsOfficeAgent[]) => void;
  setLayerNodes: (nodes: LayerNode[]) => void;
  setRosterSlots: (slots: StudioRosterSlotLike[]) => void;
}

declare global {
  interface Window {
    __teamHarness?: HarnessApi;
  }
}

function Harness() {
  const [agents, setAgents] = useState<AgentTeamsOfficeAgent[]>(BASE_AGENTS);
  const [runtimeStatus, setRuntimeStatus] = useState<AgentTeamsSidebarTeam['status']>('running');
  const [selectedAgentId, setSelectedAgentId] = useState('agent-lead');
  const [sessionTitle, setSessionTitle] = useState('共享会话 A · 3D 协作空间');
  const [rosterSlots, setRosterSlots] = useState<StudioRosterSlotLike[]>(BASE_ROSTER);

  window.__teamHarness = {
    setSelected: setSelectedAgentId,
    setRuntimeStatus,
    setSessionTitle,
    setAgents,
    setLayerNodes: (nodes) => useLayerStore.getState().replaceAll(nodes),
    setRosterSlots,
    setStatuses: (statuses) =>
      setAgents((prev) =>
        prev.map((agent, i) => ({ ...agent, status: statuses[i] ?? agent.status })),
      ),
  };

  // 根会话（reception）metadata.teamDefinition.memberSlots = AI 创建的团队编制。
  const sessions = useMemo(
    () => [
      {
        id: 'reception-1',
        metadataJson: JSON.stringify({ teamDefinition: { memberSlots: rosterSlots } }),
        parentSessionId: null,
        roleLayer: 'reception',
        stateStatus: 'running',
        title: '主会话',
        updatedAt: '2026-12-25T00:00:00.000Z',
        workspacePath: null,
      },
    ],
    [rosterSlots],
  );

  const data = {
    ...EMPTY_VIEW_DATA,
    sessions,
    officeAgents: agents,
    taskLanes: BASE_TASK_LANES,
    metricCards: [
      { icon: 'members', label: '成员', value: String(rosterSlots.length) },
      { icon: 'tasks', label: '任务', value: '3/8' },
      { icon: 'conversation', label: '汇报', value: '12' },
    ],
    footerStats: [
      { label: '总', value: '6' },
      { label: '运行', value: '3' },
      { label: '等待', value: '2' },
      { label: '异常', value: '0' },
    ],
    activityStats: {
      read: 7,
      tool_use: 9,
      write: 3,
      assistant_message: 5,
      task_complete: 2,
      error: 0,
    },
    topSummary: {
      title: 'Atlas 团队工作空间',
      memberCount: `${rosterSlots.length} 成员`,
      onlineCount: '6 在线',
      status:
        runtimeStatus === 'running' ? '运行中' : runtimeStatus === 'paused' ? '已暂停' : '失败',
      description: '验收夹具',
    },
  };

  return (
    <div style={{ width: '100vw', height: '100vh', padding: 12, boxSizing: 'border-box' }}>
      <TeamRuntimeReferenceDataProvider value={data}>
        <OfficeThreeCanvas
          selectedAgentId={selectedAgentId}
          runtimeStatus={runtimeStatus}
          selectedSessionTitle={sessionTitle}
          onSelectAgent={setSelectedAgentId}
          receptionSessionId="reception-1"
          composerEnabled
          onOpenSession={() => undefined}
        />
      </TeamRuntimeReferenceDataProvider>
    </div>
  );
}

{
  const harnessParams = new URLSearchParams(window.location.search);
  document.documentElement.dataset.theme = harnessParams.get('theme') ?? 'aurora';
  document.documentElement.dataset.mode = harnessParams.get('mode') ?? 'light';
}

// 默认注入层级节点夹具：验证同一部门（层级）多个成员围坐圆桌。
useLayerStore.getState().replaceAll(BASE_LAYER_NODES);

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<Harness />);
}
