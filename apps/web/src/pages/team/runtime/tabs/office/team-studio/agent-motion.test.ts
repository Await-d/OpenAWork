import { describe, expect, it } from 'vitest';
import type { AgentTeamsOfficeAgent } from '../../../data/team-runtime-types.js';
import { AgentMotionController, buildWalkPath, sampleMotionPath } from './agent-motion.js';
import {
  STAGE_RADIUS,
  STUDIO_DEPARTMENTS,
  buildStudioAgents,
  getSeatLayout,
} from './studio-data.js';
import type { StudioLayerNodeLike } from './types.js';

const SOURCE: AgentTeamsOfficeAgent[] = [
  {
    id: 'lead',
    label: '[L] 负责人',
    status: 'discussing',
    accent: 'var(--warning)',
    crown: true,
    note: '',
    x: 0,
    y: 0,
  },
  {
    id: 'research',
    label: '研究员A',
    status: 'working',
    accent: 'var(--accent)',
    note: '',
    x: 0,
    y: 0,
  },
  {
    id: 'exec',
    label: '执行者',
    status: 'working',
    accent: 'var(--complement)',
    note: '',
    x: 0,
    y: 0,
  },
  {
    id: 'critic',
    label: '批评者',
    status: 'resting',
    accent: 'var(--danger)',
    note: '',
    x: 0,
    y: 0,
  },
];

function runningAgents(statuses?: Array<AgentTeamsOfficeAgent['status']>) {
  const source = statuses
    ? SOURCE.map((a, i) => ({ ...a, status: statuses[i] ?? a.status }))
    : SOURCE;
  return buildStudioAgents({ officeAgents: source, runtimeStatus: 'running' });
}

function node(sessionId: string, personaKey: string, state = 'running'): StudioLayerNodeLike {
  return { sessionId, roleLayer: 'executor', state, personaKey, displayName: personaKey };
}

describe('AgentMotionController · 功能区座位与行走', () => {
  it('首次同步直接落到对应功能区座位，不触发行走', () => {
    const controller = new AgentMotionController(STAGE_RADIUS);
    const agents = runningAgents();
    const result = controller.sync(agents, true);
    expect(result.startedWalkSeats).toEqual([]);
    expect(Array.from(controller.motions.values()).map((m) => m.targetSeat)).toEqual(
      agents.map((a) => a.seat),
    );
    expect(getSeatLayout(agents[0]!.seat).zone).toBe('department');
    expect(getSeatLayout(agents[1]!.seat).zone).toBe('work');
    expect(getSeatLayout(agents[2]!.seat).zone).toBe('work');
    expect(getSeatLayout(agents[3]!.seat).zone).toBe('rest');
    const lead = controller.motions.get('lead')!;
    const layout = getSeatLayout(agents[0]!.seat);
    expect(lead.x).toBeCloseTo(layout.pos[0], 5);
    expect(lead.z).toBeCloseTo(layout.pos[1], 5);
    expect(lead.yaw).toBeCloseTo(layout.yaw, 5);
    expect(Array.from(controller.motions.values()).every((m) => !m.walking)).toBe(true);
  });

  it('状态变化时切换到对应功能区并启动行走（工作 ↔ 休息 / 讨论）', () => {
    const controller = new AgentMotionController(STAGE_RADIUS);
    controller.sync(runningAgents(), true);
    const changed = runningAgents(['resting', 'discussing', 'resting', 'working']);
    const result = controller.sync(changed, false);
    expect(result.startedWalkSeats.length).toBeGreaterThan(0);
    expect(Array.from(controller.motions.values()).map((m) => m.targetSeat)).toEqual(
      changed.map((a) => a.seat),
    );
    expect(getSeatLayout(changed[0]!.seat).zone).toBe('rest');
    expect(getSeatLayout(changed[1]!.seat).zone).toBe('department');
    expect(getSeatLayout(changed[2]!.seat).zone).toBe('rest');
    expect(getSeatLayout(changed[3]!.seat).zone).toBe('work');
    expect(controller.motions.get('lead')?.walking).toBe(true);
    expect(controller.motions.get('critic')?.walking).toBe(true);
    const arrived = controller.advance(10);
    expect(arrived.sort()).toEqual(
      changed
        .map((a) => a.seat)
        .filter((seat) => result.startedWalkSeats.includes(seat))
        .sort(),
    );
    expect(Array.from(controller.motions.values()).every((m) => !m.walking)).toBe(true);
  });

  it('部门内插入新成员使顺位后移时启动行走，advance 到点后落位到新座位', () => {
    const controller = new AgentMotionController(STAGE_RADIUS);
    const initial = buildStudioAgents({
      officeAgents: [],
      layerNodes: [node('sb', 'executor:b', 'pending'), node('sc', 'executor:c', 'pending')],
      runtimeStatus: 'running',
    });
    expect(initial.map((a) => a.seat)).toEqual(['executor:0', 'executor:1']);
    controller.sync(initial, true);

    // 新成员 id 排序靠前 → 进入 slot 0，原 b / c 顺位后移到 slot 1 / 2。
    const withNew = buildStudioAgents({
      officeAgents: [],
      layerNodes: [
        node('sa', 'executor:a', 'pending'),
        node('sb', 'executor:b', 'pending'),
        node('sc', 'executor:c', 'pending'),
      ],
      runtimeStatus: 'running',
    });
    const result = controller.sync(withNew, false);
    expect(result.startedWalkSeats).toEqual(['executor:1', 'executor:2']);
    expect(controller.motions.get('executor:a')?.walking).toBe(false);
    const b = controller.motions.get('executor:b')!;
    const c = controller.motions.get('executor:c')!;
    expect(b.targetSeat).toBe('executor:1');
    expect(c.targetSeat).toBe('executor:2');
    expect(b.walking).toBe(true);
    expect(c.walking).toBe(true);
    expect(b.path.length).toBeGreaterThan(0);

    const arrived = controller.advance(10);
    expect(arrived.sort()).toEqual(['executor:1', 'executor:2']);
    expect(b.walking).toBe(false);
    expect(c.walking).toBe(false);
    const layoutB = getSeatLayout('executor:1');
    expect(b.x).toBeCloseTo(layoutB.pos[0], 5);
    expect(b.z).toBeCloseTo(layoutB.pos[1], 5);
    expect(b.yaw).toBeCloseTo(layoutB.yaw, 5);
  });

  it('部门内成员离场时：上报移除 id，后续成员顺位前移并走回空出的座位', () => {
    const controller = new AgentMotionController(STAGE_RADIUS);
    controller.sync(
      buildStudioAgents({
        officeAgents: [],
        layerNodes: [
          node('sa', 'executor:a', 'pending'),
          node('sb', 'executor:b', 'pending'),
          node('sc', 'executor:c', 'pending'),
        ],
        runtimeStatus: 'running',
      }),
      true,
    );
    const result = controller.sync(
      buildStudioAgents({
        officeAgents: [],
        layerNodes: [node('sa', 'executor:a', 'pending'), node('sc', 'executor:c', 'pending')],
        runtimeStatus: 'running',
      }),
      false,
    );
    expect(result.removedIds).toEqual(['executor:b']);
    expect(result.startedWalkSeats).toEqual(['executor:1']);
    const c = controller.motions.get('executor:c')!;
    expect(c.targetSeat).toBe('executor:1');
    expect(c.walking).toBe(true);
    const arrived = controller.advance(10);
    expect(arrived).toEqual(['executor:1']);
    expect(controller.motions.has('executor:b')).toBe(false);
  });

  it('运行中成员变为 idle（休息）时自动走向休息区', () => {
    const controller = new AgentMotionController(STAGE_RADIUS);
    const running = buildStudioAgents({
      officeAgents: [],
      layerNodes: [node('sa', 'executor:a', 'running')],
      runtimeStatus: 'running',
    });
    controller.sync(running, true);
    expect(getSeatLayout(running[0]!.seat).zone).toBe('work');

    const idle = buildStudioAgents({
      officeAgents: [],
      layerNodes: [node('sa', 'executor:a', 'idle')],
      runtimeStatus: 'running',
    });
    expect(idle[0]?.holdSeat).toBe(false);
    expect(getSeatLayout(idle[0]!.seat).zone).toBe('rest');
    const result = controller.sync(idle, false);
    expect(result.startedWalkSeats).toEqual([idle[0]!.seat]);
    expect(controller.motions.get('executor:a')?.walking).toBe(true);

    controller.advance(10);
    const layout = getSeatLayout(idle[0]!.seat);
    const motion = controller.motions.get('executor:a')!;
    expect(motion.walking).toBe(false);
    expect(motion.x).toBeCloseTo(layout.pos[0], 5);
    expect(motion.z).toBeCloseTo(layout.pos[1], 5);
  });

  it('holdSeat（暂停 / 失败 / 完成）原地收敛：不触发新的行走', () => {
    const controller = new AgentMotionController(STAGE_RADIUS);
    controller.sync(runningAgents(), true);
    const before = Array.from(controller.motions.values()).map((m) => m.targetSeat);
    const paused = buildStudioAgents({
      officeAgents: SOURCE,
      runtimeStatus: 'paused',
      topSummaryStatus: '已暂停',
    });
    expect(paused.every((a) => a.holdSeat === true && a.status === 'resting')).toBe(true);

    const result = controller.sync(paused, false);
    expect(result.startedWalkSeats).toEqual([]);
    expect(Array.from(controller.motions.values()).map((m) => m.targetSeat)).toEqual(before);
    expect(Array.from(controller.motions.values()).every((m) => !m.walking)).toBe(true);
  });
});

describe('walk path helpers', () => {
  it('路径终点等于目标座位，采样端点正确', () => {
    const path = buildWalkPath(0, 0, 1.2, -0.8, STAGE_RADIUS);
    expect(path.length).toBe(14);
    const last = path[path.length - 1]!;
    expect(last[0]).toBeCloseTo(1.2, 5);
    expect(last[1]).toBeCloseTo(-0.8, 5);
    expect(sampleMotionPath(path, 1)).toEqual(last);
    expect(sampleMotionPath(path, 0)).toEqual(path[0]);
    expect(sampleMotionPath([], 0.5)).toEqual([0, 0]);
    expect(sampleMotionPath([[1, 2]], 0.3)).toEqual([1, 2]);
  });

  it('距离过近时直接返回终点', () => {
    expect(buildWalkPath(0, 0, 0.1, 0, STAGE_RADIUS)).toEqual([[0.1, 0]]);
  });

  it('跨功能区行走路径绕开部门圆桌障碍', () => {
    const from = getSeatLayout('work:5');
    const to = getSeatLayout('rest:0');
    const path = buildWalkPath(from.pos[0], from.pos[1], to.pos[0], to.pos[1], STAGE_RADIUS);
    expect(path.length).toBe(14);
    for (const pt of path) {
      for (const dept of STUDIO_DEPARTMENTS) {
        const dist = Math.hypot(pt[0] - dept.center[0], pt[1] - dept.center[1]);
        expect(dist).toBeGreaterThan(1.4);
      }
    }
  });
});
