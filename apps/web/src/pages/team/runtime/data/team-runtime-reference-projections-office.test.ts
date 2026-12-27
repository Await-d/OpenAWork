import { describe, expect, it } from 'vitest';
import type { AgentTeamsRoleChip } from './team-runtime-types.js';
import { buildOfficeAgentsProjection } from './team-runtime-reference-projections.js';

function roleChips(): AgentTeamsRoleChip[] {
  return [
    {
      accent: 'var(--warning)',
      badge: '团',
      id: 'agent-lead',
      leader: true,
      provider: 'Leader',
      role: '负责人',
      status: '运行中',
    },
    {
      accent: 'var(--accent)',
      badge: '研',
      id: 'agent-research',
      provider: 'Researcher',
      role: '研究员',
      status: '运行中',
    },
    {
      accent: 'var(--complement)',
      badge: '执',
      id: 'agent-exec',
      provider: 'Executor',
      role: '执行者',
      status: '运行中',
    },
    {
      accent: 'var(--danger)',
      badge: '审',
      id: 'agent-critic',
      provider: 'Reviewer',
      role: '批评者',
      status: '空闲',
    },
  ];
}

function roleBindings() {
  return [
    {
      role: 'planner',
      roleLabel: '规划',
      selectedAgent: { id: 'agent-lead', label: '负责人', canonicalRole: { coreRole: 'planner' } },
    },
    {
      role: 'researcher',
      roleLabel: '研究',
      selectedAgent: {
        id: 'agent-research',
        label: '研究员',
        canonicalRole: { coreRole: 'researcher' },
      },
    },
    {
      role: 'executor',
      roleLabel: '执行',
      selectedAgent: { id: 'agent-exec', label: '执行者', canonicalRole: { coreRole: 'executor' } },
    },
    {
      role: 'reviewer',
      roleLabel: '审查',
      selectedAgent: {
        id: 'agent-critic',
        label: '批评者',
        canonicalRole: { coreRole: 'reviewer' },
      },
    },
  ];
}

describe('buildOfficeAgentsProjection · 3D 角色动作数据', () => {
  it('把角色绑定标签 / 任务完成率 / 状态映射进 officeAgents', () => {
    const result = buildOfficeAgentsProjection({
      activeSharedSession: null,
      collaborationTasks: [
        { status: 'completed', assignedAgent: 'agent-research' },
        { status: 'in_progress', assignedAgent: 'agent-research' },
      ],
      isSelectedTeamPaused: false,
      roleBindings: roleBindings(),
      roleChips: roleChips(),
      taskLaneCount: 2,
    });

    expect(result).toHaveLength(4);
    expect(result.map((agent) => agent.role)).toEqual(['规划', '研究', '执行', '审查']);
    expect(result[1]?.progress).toBe(50);
    expect(result[0]?.status).toBe('discussing');
    expect(result[3]?.status).toBe('resting');
    expect(result[0]?.crown).toBe(true);
  });

  it('暂停时全部角色收敛为 resting', () => {
    const result = buildOfficeAgentsProjection({
      activeSharedSession: null,
      collaborationTasks: [],
      isSelectedTeamPaused: true,
      roleBindings: roleBindings(),
      roleChips: roleChips(),
      taskLaneCount: 0,
    });
    expect(result.every((agent) => agent.status === 'resting')).toBe(true);
  });
});
