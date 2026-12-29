import { describe, expect, it, vi } from 'vitest';
import type { AgentTeamsOfficeAgent } from '../../../data/team-runtime-types.js';
import {
  CHARACTER_STYLE_POOL,
  DECK_RADIUS,
  DEPT_SEAT_IDS,
  MAX_DEPT_SEATS,
  REST_SEAT_IDS,
  SEAT_RING_RADIUS,
  SEAT_RING_STEP,
  SEAT_Y,
  STUDIO_DEPARTMENTS,
  STUDIO_DEPARTMENT_BY_ID,
  WORK_SEAT_IDS,
  WORK_ZONE_SEATS,
  applyStudioAgentLatestMessages,
  assignZoneSeats,
  buildStudioAgents,
  buildStudioDepartmentTags,
  buildStudioSceneTextures,
  cleanAgentLabel,
  getSeatLayout,
  groupStudioAgentsByDepartment,
  makeSeatId,
  parseTeamRosterSlots,
  pickStyleIndex,
  poseFromStatus,
  resolveInteractionAnchor,
  resolveStudioAccentHex,
  resolveStudioStatusLabel,
} from './studio-data.js';
import type { StudioAgent, StudioLayerNodeLike, StudioRosterSlotLike } from './types.js';

function buildAgents(): AgentTeamsOfficeAgent[] {
  return [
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
}

describe('buildStudioAgents · 生产数据 → 部门圆桌成员', () => {
  it('角色绑定成员按槽位归入 4 个部门圆桌，保留 id / 备注 / 王冠并去掉 [L] 前缀', () => {
    const agents = buildStudioAgents({
      officeAgents: buildAgents(),
      runtimeStatus: 'running',
      topSummaryStatus: '运行中',
    });

    expect(agents).toHaveLength(4);
    expect(agents.map((a) => a.department)).toEqual(['pm1', 'pm2', 'executor', 'reviewer']);
    expect(agents.map((a) => a.departmentLabel)).toEqual(['规划层', '管控层', '执行层', '评审层']);
    const seats = agents.map((a) => a.seat);
    // 讨论态留在部门圆桌，工作态去工作区工位，休息态去休息区沙发。
    expect(seats[0]).toBe('pm1:0');
    expect(getSeatLayout(seats[1]!).zone).toBe('work');
    expect(getSeatLayout(seats[2]!).zone).toBe('work');
    expect(getSeatLayout(seats[3]!).zone).toBe('rest');
    expect(new Set(seats).size).toBe(4);
    expect(agents.every((a) => getSeatLayout(a.seat).pos.length === 2)).toBe(true);
    expect(agents.map((a) => a.id)).toEqual([
      'agent-lead',
      'agent-research',
      'agent-exec',
      'agent-critic',
    ]);
    expect(agents.map((a) => a.name)).toEqual(['负责人', '研究员A', '执行者', '批评者']);
    expect(agents.map((a) => a.crown)).toEqual([true, false, false, false]);
    expect(agents.every((a) => a.holdSeat === false)).toBe(true);
    expect(agents[0]?.note).toBe('待处理 2 个审批');
    expect(agents[2]?.extraNote).toBe('阻塞 1 项');
    expect(agents[2]?.task).toBe('阻塞 1 项');
    // 部门主色兜底为部门 accent（jsdom 无主题 token 时走 fallback）。
    expect(agents.map((a) => a.departmentAccentHex)).toEqual([
      '#8f7ff0',
      '#3f9fe8',
      '#2fae8a',
      '#e39a3b',
    ]);
    expect(
      agents.every((a) => a.styleIndex >= 0 && a.styleIndex < CHARACTER_STYLE_POOL.length),
    ).toBe(true);
  });

  it('状态决定姿态与状态文案；非 running 时会话状态覆盖角色状态', () => {
    const running = buildStudioAgents({ officeAgents: buildAgents(), runtimeStatus: 'running' });
    expect(running.map((a) => a.status)).toEqual(['discussing', 'working', 'working', 'resting']);
    expect(running.map((a) => a.pose)).toEqual(['discuss', 'work', 'work', 'rest']);
    expect(running.map((a) => a.statusLabel)).toEqual(['讨论中', '工作中', '工作中', '休息中']);

    const paused = buildStudioAgents({ officeAgents: buildAgents(), runtimeStatus: 'paused' });
    expect(paused.every((a) => a.statusLabel === '已暂停')).toBe(true);
  });

  it('accent 仅接受 CSS 颜色 / 变量，否则回落到部门主色；非法状态回落 resting', () => {
    const agents = buildStudioAgents({
      officeAgents: [
        {
          id: 'a1',
          label: 'A',
          status: 'unknown' as AgentTeamsOfficeAgent['status'],
          accent: 'not a color; background:url(x)',
          note: '',
          x: 0,
          y: 0,
        },
      ],
    });
    expect(agents[0]?.department).toBe('pm1');
    expect(agents[0]?.status).toBe('resting');
    expect(agents[0]?.pose).toBe('rest');
    expect(agents[0]?.accent).toBe(STUDIO_DEPARTMENT_BY_ID.pm1.color);
    expect(agents[0]?.accentHex).toBe('#8f7ff0');
    expect(agents[0]?.accentSoft).toBe('#e3ddff');
  });

  it('超过 4 名角色绑定成员时按槽位循环归入部门，并为重复 id 生成唯一标识', () => {
    const source: AgentTeamsOfficeAgent[] = Array.from({ length: 10 }, (_, index) => ({
      id: index < 2 ? 'dup' : `agent-${index}`,
      label: `成员 ${index}`,
      status: 'working',
      accent: 'var(--accent)',
      note: '',
      x: 0,
      y: 0,
    }));
    const agents = buildStudioAgents({ officeAgents: source });
    expect(agents).toHaveLength(10);
    expect(new Set(agents.map((a) => a.id)).size).toBe(10);
    expect(new Set(agents.map((a) => a.seat)).size).toBe(10);
    // 部门顺序 × 槽位顺序：pm1 3 人 / pm2 3 人 / executor 2 人 / reviewer 2 人。
    expect(agents.map((a) => a.department)).toEqual([
      'pm1',
      'pm1',
      'pm1',
      'pm2',
      'pm2',
      'pm2',
      'executor',
      'executor',
      'reviewer',
      'reviewer',
    ]);
    // 工作区容量 6：6 人进工作区，其余溢出成员回落到各自部门圆桌席位。
    const workAssigned = agents.filter((a) => a.seat.startsWith('work:'));
    expect(workAssigned).toHaveLength(WORK_ZONE_SEATS);
    expect(new Set(workAssigned.map((a) => a.seat)).size).toBe(WORK_ZONE_SEATS);
    const overflow = agents.filter((a) => !a.seat.startsWith('work:'));
    expect(overflow).toHaveLength(agents.length - WORK_ZONE_SEATS);
    expect(overflow.every((a) => a.seat.startsWith(`${a.department}:`))).toBe(true);
    expect(agents.find((a) => a.department === 'pm2')?.id).toBe('dup-1');
  });

  it('空数据返回空数组', () => {
    expect(buildStudioAgents({ officeAgents: [] })).toEqual([]);
  });

  it('透传角色名 / 进度 / accentHex，并把非 running 会话统一收敛为 resting 姿态', () => {
    const built = buildStudioAgents({
      officeAgents: [
        {
          id: 'a1',
          label: '规划者',
          status: 'working',
          accent: '#ff8b7b',
          role: '规划层',
          progress: 72,
          note: '推进中',
          x: 0,
          y: 0,
        },
        {
          id: 'a2',
          label: '执行者',
          status: 'discussing',
          accent: 'var(--accent)',
          progress: 180,
          note: '',
          x: 0,
          y: 0,
        },
      ],
      runtimeStatus: 'failed',
      topSummaryStatus: '失败',
    });
    expect(built[0]?.department).toBe('pm1');
    expect(built[0]?.status).toBe('resting');
    expect(built[0]?.pose).toBe('rest');
    expect(built[0]?.holdSeat).toBe(true);
    expect(built[0]?.statusLabel).toBe('失败');
    expect(built[0]?.role).toBe('规划层');
    expect(built[0]?.progress).toBe(72);
    expect(built[0]?.accentHex).toBe('#ff8b7b');
    expect(built[1]?.progress).toBe(100);
    expect(built[1]?.accentHex).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('层级节点按 roleLayer 归入部门圆桌：座位顺位、状态映射与过滤接待层', () => {
    const layerNodes: StudioLayerNodeLike[] = [
      {
        sessionId: 's-exec-2',
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:frontend',
        displayName: '前端实现',
        title: '实现圆桌视图',
      },
      {
        sessionId: 's-exec-1',
        roleLayer: 'executor',
        state: 'pending',
        personaKey: 'executor:backend',
        displayName: '接口联调',
        title: '',
      },
      {
        sessionId: 's-exec-3',
        roleLayer: 'executor',
        state: 'completed',
        personaKey: null,
        displayName: '回归验证',
      },
      {
        sessionId: 's-pm1-1',
        roleLayer: 'pm1',
        state: 'running',
        personaKey: 'pm1:architect',
        displayName: '架构规划',
      },
      {
        sessionId: 's-rev-1',
        roleLayer: 'tester',
        state: 'running',
        personaKey: 'tester:qa',
        displayName: '质量测试',
      },
      { sessionId: 's-reception', roleLayer: 'reception', state: 'running' },
      { sessionId: 's-user', roleLayer: 'user', state: 'running' },
    ];
    const agents = buildStudioAgents({
      officeAgents: [],
      layerNodes,
      runtimeStatus: 'running',
    });
    expect(agents.map((a) => a.department)).toEqual([
      'pm1',
      'executor',
      'executor',
      'executor',
      'reviewer',
    ]);
    expect(agents.map((a) => a.id)).toEqual([
      'pm1:architect',
      'executor:backend',
      'executor:frontend',
      'layer:executor:s-exec-3',
      'tester:qa',
    ]);
    const seats = agents.map((a) => a.seat);
    expect(getSeatLayout(seats[0]!).zone).toBe('work');
    expect(seats[1]).toBe('executor:0');
    expect(getSeatLayout(seats[2]!).zone).toBe('work');
    expect(getSeatLayout(seats[3]!).zone).toBe('rest');
    expect(getSeatLayout(seats[4]!).zone).toBe('work');
    expect(new Set(seats).size).toBe(5);
    expect(agents.map((a) => a.name)).toEqual([
      '架构规划',
      '接口联调',
      '前端实现',
      '回归验证',
      '质量测试',
    ]);
    expect(agents.every((a) => a.external === false)).toBe(true);
    expect(agents.slice(1, 4).map((a) => a.status)).toEqual(['discussing', 'working', 'resting']);
    expect(agents.slice(1, 4).map((a) => a.statusLabel)).toEqual(['等待中', '工作中', '已完成']);
    expect(agents.slice(1, 4).map((a) => a.holdSeat)).toEqual([false, false, false]);
    expect(agents[1]?.task).toBe(STUDIO_DEPARTMENT_BY_ID.executor.duty);
    expect(agents[2]?.task).toBe('实现圆桌视图');
    expect(agents[2]?.note).toBe('实现圆桌视图');
  });

  it('同一 personaKey 的多个会话各自成为独立成员；首个会话认领外部绑定成员', () => {
    const agents = buildStudioAgents({
      officeAgents: [
        {
          id: 'executor',
          label: '执行者',
          status: 'resting',
          accent: 'var(--complement)',
          role: '执行层',
          note: '',
          x: 0,
          y: 0,
        },
      ],
      layerNodes: [
        {
          sessionId: 's1',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor',
          displayName: '绑定成员',
          title: '任务 A',
        },
        {
          sessionId: 's2',
          roleLayer: 'executor',
          state: 'pending',
          personaKey: 'executor:frontend',
          displayName: '前端实现',
        },
        {
          sessionId: 's3',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor:frontend',
          displayName: '前端实现',
          title: '任务 B',
        },
      ],
      runtimeStatus: 'running',
    });
    expect(agents).toHaveLength(3);
    const bound = agents.find((a) => a.id === 'executor')!;
    expect(bound.external).toBe(true);
    expect(bound.sessionId).toBe('s1');
    expect(bound.name).toBe('执行者');
    expect(getSeatLayout(bound.seat).zone).toBe('work');
    expect(bound.status).toBe('working');
    expect(bound.statusLabel).toBe('工作中');
    expect(bound.task).toBe('任务 A');
    // 活跃会话优先作为主成员：s3(running) 接管 executor:frontend，s2(pending) 独立成额外成员。
    const front = agents.find((a) => a.id === 'executor:frontend')!;
    expect(front.external).toBe(false);
    expect(front.sessionId).toBe('s3');
    expect(front.name).toBe('前端实现 #1');
    expect(front.status).toBe('working');
    expect(front.note).toBe('任务 B');
    expect(getSeatLayout(front.seat).zone).toBe('work');
    const parallel = agents.find((a) => a.id === 'layer:executor:s2')!;
    expect(parallel.external).toBe(false);
    expect(parallel.sessionId).toBe('s2');
    expect(parallel.name).toBe('前端实现 #2');
    expect(parallel.status).toBe('discussing');
    expect(parallel.statusLabel).toBe('等待中');
    expect(getSeatLayout(parallel.seat).zone).toBe('department');
    expect(parallel.seat).not.toBe(bound.seat);
  });

  it('部门成员超过 16 人时只展示圆桌容量内的成员', () => {
    const layerNodes: StudioLayerNodeLike[] = Array.from({ length: 20 }, (_, i) => ({
      sessionId: `s-${i}`,
      roleLayer: 'executor',
      state: 'running',
      personaKey: `executor:m-${String(i).padStart(2, '0')}`,
      displayName: `成员 ${i}`,
    }));
    const agents = buildStudioAgents({ officeAgents: [], layerNodes, runtimeStatus: 'running' });
    expect(agents).toHaveLength(MAX_DEPT_SEATS);
    const seats = agents.map((a) => a.seat);
    expect(seats.filter((seat) => getSeatLayout(seat).zone === 'work')).toHaveLength(
      WORK_ZONE_SEATS,
    );
    expect(seats.filter((seat) => seat.startsWith('executor:'))).toHaveLength(
      MAX_DEPT_SEATS - WORK_ZONE_SEATS,
    );
  });

  it('部门圆桌座位布局：围绕各自桌心、面向桌心、内外圈扩席且任意两席不重叠', () => {
    const seats = DEPT_SEAT_IDS.map((seatId) => getSeatLayout(seatId));
    expect(seats).toHaveLength(STUDIO_DEPARTMENTS.length * MAX_DEPT_SEATS);
    expect(new Set(seats.map((s) => s.seat)).size).toBe(seats.length);
    for (const layout of seats) {
      expect(layout.zone).toBe('department');
      expect(layout.department).not.toBeNull();
      const center = STUDIO_DEPARTMENT_BY_ID[layout.department!].center;
      const dx = layout.pos[0] - center[0];
      const dz = layout.pos[1] - center[1];
      const dist = Math.hypot(dx, dz);
      expect(layout.ring).toBe(layout.slot < 8 ? 0 : 1);
      expect(dist).toBeCloseTo(SEAT_RING_RADIUS + layout.ring * SEAT_RING_STEP, 5);
      expect(layout.seatY).toBe(SEAT_Y);
      // 朝向向量（sin yaw, cos yaw）指向圆桌中心。
      expect(Math.sin(layout.yaw)).toBeCloseTo(-dx / dist, 5);
      expect(Math.cos(layout.yaw)).toBeCloseTo(-dz / dist, 5);
    }
    for (let i = 0; i < seats.length; i++) {
      for (let j = i + 1; j < seats.length; j++) {
        const d = Math.hypot(
          seats[i]!.pos[0] - seats[j]!.pos[0],
          seats[i]!.pos[1] - seats[j]!.pos[1],
        );
        expect(d).toBeGreaterThan(0.9);
      }
    }
    // 未知座位 key 回落到 pm1:0。
    expect(getSeatLayout('unknown').seat).toBe(makeSeatId('pm1', 0));
  });

  it('工作区 / 休息区席位：朝向合理、落在甲板内且任意两席不重叠', () => {
    const workSeats = WORK_SEAT_IDS.map((id) => getSeatLayout(id));
    const restSeats = REST_SEAT_IDS.map((id) => getSeatLayout(id));
    const zoneSeats = [...workSeats, ...restSeats];
    expect(zoneSeats).toHaveLength(WORK_ZONE_SEATS + REST_SEAT_IDS.length);
    expect(new Set(zoneSeats.map((s) => s.seat)).size).toBe(zoneSeats.length);
    for (const layout of zoneSeats) {
      expect(layout.department).toBeNull();
      expect(Math.hypot(layout.pos[0], layout.pos[1])).toBeLessThan(DECK_RADIUS);
    }
    // 工作区两排背靠背工位：后排面向 +Z（朝镜头），前排面向 -Z（朝舞台）。
    for (const layout of workSeats) {
      expect(Math.abs(Math.cos(layout.yaw))).toBeCloseTo(1, 5);
      expect(Math.abs(Math.sin(layout.yaw))).toBeCloseTo(0, 5);
      expect(layout.seatY).toBe(SEAT_Y);
    }
    // 休息区沙发与单人椅（前 5 席）面向茶几；吧台凳面向吧台；窗边懒人沙发面向室内。
    for (const layout of restSeats.slice(0, 5)) {
      expect(layout.seatY).toBe(SEAT_Y);
      const toTableX = 6.3 - layout.pos[0];
      const toTableZ = 6.2 - layout.pos[1];
      const len = Math.hypot(toTableX, toTableZ) || 1;
      const dot = Math.sin(layout.yaw) * (toTableX / len) + Math.cos(layout.yaw) * (toTableZ / len);
      expect(dot).toBeGreaterThan(0.6);
    }
    for (const layout of restSeats.slice(5, 7)) {
      expect(Math.sin(layout.yaw)).toBeCloseTo(-1, 5);
      expect(Math.cos(layout.yaw)).toBeCloseTo(0, 5);
      expect(layout.seatY).toBeCloseTo(0.68, 5);
    }
    for (const layout of restSeats.slice(7)) {
      expect(Math.cos(layout.yaw)).toBeCloseTo(1, 5);
      expect(layout.seatY).toBeCloseTo(0.32, 5);
    }
    const all = [...DEPT_SEAT_IDS, ...WORK_SEAT_IDS, ...REST_SEAT_IDS].map((id) =>
      getSeatLayout(id),
    );
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        expect(
          Math.hypot(all[i]!.pos[0] - all[j]!.pos[0], all[i]!.pos[1] - all[j]!.pos[1]),
        ).toBeGreaterThan(0.5);
      }
    }
  });

  it('状态变化时成员在功能区之间切换座位，同一成员集合下座位稳定', () => {
    const source = buildAgents();
    const first = buildStudioAgents({ officeAgents: source, runtimeStatus: 'running' });
    const again = buildStudioAgents({ officeAgents: source, runtimeStatus: 'running' });
    expect(again.map((a) => a.seat)).toEqual(first.map((a) => a.seat));
    const research = first.find((a) => a.id === 'agent-research')!;
    expect(getSeatLayout(research.seat).zone).toBe('work');
    // 研究员A 从 working → resting：座位切到休息区，其余人座位保持不变。
    const next = buildStudioAgents({
      officeAgents: source.map((a) =>
        a.id === 'agent-research' ? { ...a, status: 'resting' as const } : a,
      ),
      runtimeStatus: 'running',
    });
    const moved = next.find((a) => a.id === 'agent-research')!;
    expect(getSeatLayout(moved.seat).zone).toBe('rest');
    expect(moved.seat).not.toBe(research.seat);
    for (const id of ['agent-lead', 'agent-exec', 'agent-critic']) {
      expect(next.find((a) => a.id === id)?.seat).toBe(first.find((a) => a.id === id)?.seat);
    }
  });

  it('assignZoneSeats：容量内分配唯一席位，超出容量不分配', () => {
    const ids = Array.from({ length: WORK_ZONE_SEATS + 2 }, (_, i) => `agent-${i}`);
    const assigned = assignZoneSeats(ids, 'work');
    expect(assigned.size).toBe(WORK_ZONE_SEATS);
    expect(new Set(assigned.values()).size).toBe(WORK_ZONE_SEATS);
    for (const seat of assigned.values()) expect(getSeatLayout(seat).zone).toBe('work');
    expect(Array.from(assignZoneSeats(ids, 'work').entries())).toEqual(
      Array.from(assigned.entries()),
    );
  });

  it('造型池按成员 id 稳定哈希：同一成员恒定、不同成员可分布到多个造型', () => {
    expect(pickStyleIndex('agent-lead')).toBe(pickStyleIndex('agent-lead'));
    const picks = new Set(Array.from({ length: 24 }, (_, i) => pickStyleIndex(`member-${i}`)));
    expect(picks.size).toBeGreaterThan(1);
    for (const value of picks) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(CHARACTER_STYLE_POOL.length);
    }
  });

  it('resolveInteractionAnchor：部门层 → 圆桌中心与主色，reception / 未知层 → 中央数据核心', () => {
    const pm2 = resolveInteractionAnchor('pm2');
    expect(pm2.department).toBe('pm2');
    expect(pm2.pos).toEqual(STUDIO_DEPARTMENT_BY_ID.pm2.center);
    expect(pm2.accent).toBe('#3f9fe8');
    expect(pm2.surfaceY).toBeGreaterThan(0.7);
    expect(resolveInteractionAnchor('tester').department).toBe('reviewer');
    const reception = resolveInteractionAnchor('reception');
    expect(reception.department).toBeNull();
    expect(reception.pos).toEqual([0, 0]);
    expect(reception.surfaceY).toBeLessThan(0.5);
    expect(resolveInteractionAnchor(null).department).toBeNull();
  });

  it('部门标签与名册分组：固定 4 个部门，计数与成员一致', () => {
    const agents: StudioAgent[] = buildStudioAgents({
      officeAgents: buildAgents(),
      layerNodes: [
        {
          sessionId: 's-exec-1',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor:frontend',
          displayName: '前端实现',
        },
        {
          sessionId: 's-exec-2',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor:backend',
          displayName: '接口联调',
        },
      ],
      runtimeStatus: 'running',
    });
    const groups = groupStudioAgentsByDepartment(agents);
    expect(groups.map((g) => g.department.id)).toEqual(['pm1', 'pm2', 'executor', 'reviewer']);
    expect(groups.map((g) => g.agents.length)).toEqual([1, 1, 3, 1]);
    const tags = buildStudioDepartmentTags(agents);
    expect(tags.map((t) => t.label)).toEqual(['规划层', '管控层', '执行层', '评审层']);
    expect(tags.map((t) => t.count)).toEqual([1, 1, 3, 1]);
    expect(tags.every((t) => t.total === agents.length)).toBe(true);
    expect(tags[2]?.center).toEqual(STUDIO_DEPARTMENT_BY_ID.executor.center);
    expect(tags.every((t) => /^#[0-9a-f]{6}$/.test(t.accentHex))).toBe(true);
  });
});

describe('团队编制 · AI 创建的角色名称与部门成员', () => {
  const ROSTER: StudioRosterSlotLike[] = [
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
      id: 'executor-frontend',
      layer: 'executor',
      specialty: 'frontend',
      displayName: '前端开发者',
      personaKey: 'executor:frontend',
    },
    {
      id: 'executor-custom',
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
      id: 'reception-intake',
      layer: 'reception',
      specialty: 'intake',
      displayName: '接待官 / 需求澄清官',
      personaKey: 'reception:intake',
    },
  ];

  it('有编制时以编制成员为准：名称 / 专长来自 AI 编制，未启动成员以待命中落座，角色绑定槽位不重复展示', () => {
    const agents = buildStudioAgents({
      officeAgents: buildAgents(),
      rosterSlots: ROSTER,
      runtimeStatus: 'running',
    });
    expect(agents.map((a) => a.id)).toEqual([
      'pm1:product-planning',
      'pm1:task-planning',
      'executor:frontend',
      'executor:scene-experience',
      'reviewer:code-review',
    ]);
    expect(agents.map((a) => a.department)).toEqual([
      'pm1',
      'pm1',
      'executor',
      'executor',
      'reviewer',
    ]);
    expect(agents.map((a) => a.name)).toEqual([
      '产品规划师',
      '任务拆解师',
      '前端开发者',
      '3D 视觉体验官',
      '代码评审员',
    ]);
    expect(agents.map((a) => a.role)).toEqual([
      '产品规划',
      '任务拆解',
      '前端',
      '自定义角色',
      '代码评审',
    ]);
    // 尚无运行时会话：全部待命中 → 休息区席位（5 人恰好坐满）。
    const seats = agents.map((a) => a.seat);
    expect(seats.every((seat) => getSeatLayout(seat).zone === 'rest')).toBe(true);
    expect(new Set(seats).size).toBe(5);
    expect(agents.every((a) => a.external === false)).toBe(true);
    // 尚无运行时会话：待命中 + resting 姿态。
    expect(
      agents.every((a) => a.status === 'resting' && a.statusLabel === '待命中' && a.holdSeat),
    ).toBe(true);
    expect(agents[2]?.task).toBe(STUDIO_DEPARTMENT_BY_ID.executor.duty);
    // 接待层不是部门成员；角色绑定标签（负责人等）不进入编制模式。
    expect(agents.some((a) => a.name.includes('接待官'))).toBe(false);
    expect(agents.some((a) => a.name === '负责人')).toBe(false);
  });

  it('层级节点按 personaKey 接管编制槽位；同 personaKey 的并行会话独立成成员', () => {
    const agents = buildStudioAgents({
      officeAgents: buildAgents(),
      rosterSlots: ROSTER,
      layerNodes: [
        {
          sessionId: 's1',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor:frontend',
          displayName: '前端开发者',
          title: '实现部门圆桌',
        },
        {
          sessionId: 's2',
          roleLayer: 'executor',
          state: 'pending',
          personaKey: 'executor:frontend',
          title: '补充用例',
        },
        {
          sessionId: 's3',
          roleLayer: 'pm1',
          state: 'pending',
          personaKey: 'pm1:task-planning',
          displayName: '任务拆解师',
          title: '梳理任务清单',
        },
        {
          sessionId: 's4',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor:extra',
          displayName: '临时协作成员',
          title: '协助联调',
        },
      ],
      runtimeStatus: 'running',
    });
    expect(agents.map((a) => a.id)).toEqual([
      'pm1:product-planning',
      'pm1:task-planning',
      'executor:frontend',
      'executor:scene-experience',
      'executor:extra',
      'layer:executor:s2',
      'reviewer:code-review',
    ]);
    expect(agents.map((a) => a.name)).toEqual([
      '产品规划师',
      '任务拆解师',
      '前端开发者 #1',
      '3D 视觉体验官',
      '临时协作成员',
      '前端开发者 #2',
      '代码评审员',
    ]);
    const front = agents.find((a) => a.id === 'executor:frontend')!;
    expect(front.sessionId).toBe('s1');
    expect(front.status).toBe('working');
    expect(front.statusLabel).toBe('工作中');
    expect(front.note).toBe('实现部门圆桌');
    expect(front.task).toBe('实现部门圆桌');
    const parallel = agents.find((a) => a.id === 'layer:executor:s2')!;
    expect(parallel.sessionId).toBe('s2');
    expect(parallel.name).toBe('前端开发者 #2');
    expect(parallel.role).toBe('前端');
    expect(parallel.status).toBe('discussing');
    expect(parallel.statusLabel).toBe('等待中');
    expect(parallel.note).toBe('补充用例');
    const planner = agents.find((a) => a.id === 'pm1:task-planning')!;
    expect(planner.status).toBe('discussing');
    expect(planner.statusLabel).toBe('等待中');
    const extra = agents.find((a) => a.id === 'executor:extra')!;
    expect(extra.external).toBe(false);
    expect(extra.name).toBe('临时协作成员');
    expect(getSeatLayout(extra.seat).zone).toBe('work');
    expect(getSeatLayout(front.seat).zone).toBe('work');
    expect(extra.seat).not.toBe(front.seat);
    // personaKey 的专长段无法识别 → 回落部门短名。
    expect(extra.role).toBe('执行');
  });

  it('编制成员缺少 displayName 时回落专长文案，并可被会话 displayName 补全', () => {
    const agents = buildStudioAgents({
      officeAgents: [],
      rosterSlots: [
        {
          id: 'executor-x',
          layer: 'executor',
          specialty: 'frontend',
          displayName: '  ',
          personaKey: 'executor:x',
        },
      ],
      layerNodes: [
        {
          sessionId: 'sx',
          roleLayer: 'executor',
          state: 'idle',
          personaKey: 'executor:x',
          displayName: 'AI 起名的小前',
        },
      ],
      runtimeStatus: 'running',
    });
    expect(agents).toHaveLength(1);
    expect(agents[0]?.name).toBe('AI 起名的小前');
    expect(agents[0]?.role).toBe('前端');
    expect(agents[0]?.statusLabel).toBe('待命中');
  });

  it('层级节点 substate 提供实时动作与阶段进度；无 substate 时回落状态文案', () => {
    const agents = buildStudioAgents({
      officeAgents: [],
      rosterSlots: [
        {
          id: 'pm1-product-planner',
          layer: 'pm1',
          specialty: 'product-planning',
          displayName: '产品规划师',
          personaKey: 'pm1:product-planning',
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
      ],
      layerNodes: [
        {
          sessionId: 's1',
          roleLayer: 'pm1',
          state: 'running',
          personaKey: 'pm1:product-planning',
          substate: 'drafting_plan',
          title: '拆解目标',
        },
        {
          sessionId: 's2',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor:frontend',
          substate: 'implementing',
          title: '实现圆桌',
        },
        {
          sessionId: 's3',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor:backend',
          substate: 'idle',
          title: '待命',
        },
      ],
      runtimeStatus: 'running',
    });
    const planner = agents.find((a) => a.id === 'pm1:product-planning')!;
    expect(planner.action).toBe('草拟计划');
    // SUBSTATE_C_ORDER：drafting_plan 位于 4/8 → 50%。
    expect(planner.progress).toBe(50);
    const front = agents.find((a) => a.id === 'executor:frontend')!;
    expect(front.action).toBe('实现中');
    // SUBSTATE_E_ORDER：implementing 位于 1/3 → 33%。
    expect(front.progress).toBe(33);
    const back = agents.find((a) => a.id === 'executor:backend')!;
    // substate=idle 不覆盖状态文案，进度回落默认值。
    expect(back.action).toBe('工作中');
    expect(back.progress).toBe(65);
    // 未启动会话的编制成员：实时动作 = 待命中。
    expect(agents.find((a) => a.id === 'reviewer:code-review')).toBeUndefined();
  });

  it('layerMessages 提供每个成员的最新对话摘要与流式状态（按 sessionId 映射，流式优先）', () => {
    const agents = buildStudioAgents({
      officeAgents: [],
      rosterSlots: [
        {
          id: 'pm1-product-planner',
          layer: 'pm1',
          specialty: 'product-planning',
          displayName: '产品规划师',
          personaKey: 'pm1:product-planning',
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
      ],
      layerNodes: [
        {
          sessionId: 's1',
          roleLayer: 'pm1',
          state: 'running',
          personaKey: 'pm1:product-planning',
          displayName: '产品规划师',
        },
        {
          sessionId: 's2',
          roleLayer: 'executor',
          state: 'running',
          personaKey: 'executor:frontend',
          displayName: '前端开发者',
        },
      ],
      layerMessages: [
        // 未命中 sessionId 时按「部门 + 成员名」兜底匹配。
        {
          sessionIds: ['not-in-store'],
          layer: 'pm1',
          displayName: '产品规划师',
          messages: [{ role: 'assistant', content: '兜底匹配消息' }],
        },
        {
          sessionIds: ['s1'],
          layer: 'pm1',
          displayName: '产品规划师',
          messages: [
            { id: 'u1', role: 'user', content: '开始规划' },
            { id: 'a1', role: 'assistant', content: '已完成  需求梳理，\n下一步拆解任务' },
          ],
        },
        {
          sessionIds: ['s2'],
          layer: 'executor',
          displayName: '前端开发者',
          messages: [{ id: 'old', role: 'assistant', content: '旧消息' }],
          streamingMessage: {
            id: 'stream-x',
            role: 'assistant',
            content: '正在实现部门圆桌视图的标签避让逻辑',
          },
        },
      ],
      runtimeStatus: 'running',
    });
    const planner = agents.find((a) => a.id === 'pm1:product-planning')!;
    expect(planner.latestMessage).toBe('已完成 需求梳理， 下一步拆解任务');
    expect(planner.latestMessageId).toBe('a1');
    expect(planner.latestMessageStreaming).toBeUndefined();
    const front = agents.find((a) => a.id === 'executor:frontend')!;
    expect(front.latestMessage).toBe('正在实现部门圆桌视图的标签避让逻辑');
    expect(front.latestMessageId).toBe('stream-x');
    expect(front.latestMessageStreaming).toBe(true);
    // 没有会话消息的成员不挂最新对话。
    expect(agents.find((a) => a.id === 'executor:backend')?.latestMessage).toBeUndefined();
  });

  it('parseTeamRosterSlots 从根会话 metadata.teamDefinition.memberSlots 解析编制（优先主会话）', () => {
    const metadataJson = JSON.stringify({
      teamDefinition: {
        memberSlots: [
          {
            id: 'executor-frontend',
            layer: 'executor',
            specialty: 'frontend',
            displayName: '前端开发者',
            personaKey: 'executor:frontend',
          },
          { id: 'broken' },
          { id: 'reviewer-code', layer: 'reviewer', displayName: '代码评审员' },
        ],
      },
    });
    const sessions = [
      { id: 'other', parentSessionId: null, roleLayer: 'reception', metadataJson: 'not-json' },
      { id: 'reception-1', parentSessionId: null, roleLayer: 'reception', metadataJson },
      {
        id: 'child',
        parentSessionId: 'reception-1',
        roleLayer: 'executor',
        metadataJson: JSON.stringify({
          teamDefinition: { memberSlots: [{ id: 'x', layer: 'pm1', displayName: '子会话编制' }] },
        }),
      },
    ];
    const slots = parseTeamRosterSlots(sessions, 'reception-1');
    expect(slots).toEqual([
      {
        id: 'executor-frontend',
        layer: 'executor',
        displayName: '前端开发者',
        specialty: 'frontend',
        personaKey: 'executor:frontend',
      },
      {
        id: 'reviewer-code',
        layer: 'reviewer',
        displayName: '代码评审员',
        specialty: null,
        personaKey: null,
      },
    ]);
    // 未指定主会话时按 roleLayer=reception 的根会话兜底。
    expect(parseTeamRosterSlots(sessions)).toHaveLength(2);
    expect(parseTeamRosterSlots([])).toEqual([]);
    expect(
      parseTeamRosterSlots([
        { id: 'a', parentSessionId: null, roleLayer: 'reception', metadataJson: '{}' },
      ]),
    ).toEqual([]);
  });
});

describe('resolveStudioAccentHex · CSS 变量链', () => {
  it('递归解析别名 token（--warning → var(--contrast) → hex），不回落部门配色', () => {
    const tokens: Record<string, string> = {
      '--warning': 'var(--contrast)',
      '--contrast': '#f0b429',
      '--danger': 'var(--complement)',
      '--complement': '#e0497a',
    };
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation(
      () =>
        ({
          getPropertyValue: (name: string) => tokens[name] ?? '',
        }) as unknown as CSSStyleDeclaration,
    );
    expect(resolveStudioAccentHex('var(--warning)', '#ff8b7b')).toBe('#f0b429');
    expect(resolveStudioAccentHex('var(--danger)', '#7ccf9e')).toBe('#e0497a');
    expect(resolveStudioAccentHex('var(--missing, #123456)', '#ff8b7b')).toBe('#123456');
    expect(resolveStudioAccentHex('#abc', '#ff8b7b')).toBe('#aabbcc');
    spy.mockRestore();
  });
});

describe('状态与标签纯函数', () => {
  it('cleanAgentLabel 只移除 [L] 前缀', () => {
    expect(cleanAgentLabel('[L] PM1')).toBe('PM1');
    expect(cleanAgentLabel('  [l] 负责人 ')).toBe('负责人');
    expect(cleanAgentLabel('研究员A')).toBe('研究员A');
  });

  it('poseFromStatus / resolveStudioStatusLabel', () => {
    expect(poseFromStatus('working')).toBe('work');
    expect(poseFromStatus('discussing')).toBe('discuss');
    expect(poseFromStatus('resting')).toBe('rest');
    expect(resolveStudioStatusLabel('running', 'working')).toBe('工作中');
    expect(resolveStudioStatusLabel('failed', 'working')).toBe('失败');
    expect(resolveStudioStatusLabel('completed', 'resting')).toBe('已完成');
  });
});

function buildStudioAgentsFixture(): StudioAgent[] {
  return buildStudioAgents({ officeAgents: buildAgents(), runtimeStatus: 'running' });
}

describe('buildStudioSceneTextures · 真实数据驱动场景贴图', () => {
  it('4 张指标卡 / 气泡 / 白板全部取自运行数据', () => {
    const agents = buildStudioAgentsFixture();
    const textures = buildStudioSceneTextures({
      topSummary: {
        title: '团队工作空间',
        memberCount: '4 成员',
        onlineCount: '3 在线',
        status: '运行中',
      },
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
      agents,
      taskLanes: [
        {
          id: 'todo',
          title: '待办',
          cards: [
            {
              id: 't1',
              title: '补齐异常场景与回归用例',
              description: '',
              assignee: '质量评审员',
              assigneeAccent: '#3f9fe8',
              priority: 'medium',
              tags: [],
            },
            {
              id: 't2',
              title: '整理交付说明',
              description: '',
              assignee: '产品规划师',
              assigneeAccent: '#8f7ff0',
              priority: 'low',
              tags: [],
            },
          ],
        },
        {
          id: 'doing',
          title: '进行中',
          cards: [
            {
              id: 't3',
              title: '实现 3D 部门圆桌视图',
              description: '',
              assignee: '前端开发者',
              assigneeAccent: '#2fae8a',
              priority: 'high',
              tags: [],
            },
            {
              id: 't4',
              title: '补齐部门成员数据接口',
              description: '',
              assignee: '后端开发者',
              assigneeAccent: '#2fae8a',
              priority: 'high',
              tags: [],
            },
            {
              id: 't5',
              title: '打磨部门圆桌视觉与动效',
              description: '',
              assignee: '3D 视觉体验官',
              assigneeAccent: '#2fae8a',
              priority: 'medium',
              tags: [],
            },
          ],
        },
        {
          id: 'review',
          title: '待评审',
          cards: [
            {
              id: 't6',
              title: '复核渲染管线与性能',
              description: '',
              assignee: '代码评审员',
              assigneeAccent: '#3f9fe8',
              priority: 'high',
              tags: [],
            },
          ],
        },
      ],
      runtimeStatus: 'running',
      selectedSessionTitle: '共享会话 A',
    });

    expect(textures.metrics).toHaveLength(4);
    expect(textures.metrics.map((m) => m.title)).toEqual(['成员', '任务', '汇报', 'WORKING']);
    expect(textures.metrics.map((m) => m.value)).toEqual(['4', '3/8', '12', '工作中']);
    expect(textures.metrics[2]?.kind).toBe('ring');
    expect(textures.metrics[2]?.gauge).toBeCloseTo(0.5, 5);
    expect(textures.metrics[3]?.delta).toBe('专注 2 人');
    expect(textures.metrics[3]?.sub).toBe('2 名成员正在专注推进');
    expect(textures.metrics[1]?.sub).toBe('待办 2 · 进行 3 · 评审 1');
    expect(textures.bubbleTitle).toBe('专注工作中');
    expect(textures.bubbleSub).toBe('2 工作 · 1 讨论 · 1 休息');
    expect(textures.zzzTitle).toBe('RESTING · 充电中');
    expect(textures.core.title).toBe('共享会话 A');
    expect(textures.core.runtimeLabel).toBe('运行中');
    expect(textures.core.online).toBe(3);
    expect(textures.core.total).toBe(4);
    expect(textures.core.working).toBe(2);
    expect(textures.core.discussing).toBe(1);
    expect(textures.core.resting).toBe(1);
    expect(textures.core.departments.map((d) => `${d.short}:${d.count}`)).toEqual([
      '规划:1',
      '管控:1',
      '执行:1',
      '评审:1',
    ]);
    expect(textures.core.departments.every((d) => /^#[0-9a-f]{6}$/.test(d.accent))).toBe(true);
    expect(textures.core.tasks).toEqual({
      total: 6,
      todo: 2,
      doing: 3,
      review: 1,
      lanes: [
        {
          id: 'todo',
          label: '待办',
          count: 2,
          cards: [
            {
              id: 't1',
              title: '补齐异常场景与回归用例',
              assignee: '质量评审员',
              priority: 'medium',
            },
            { id: 't2', title: '整理交付说明', assignee: '产品规划师', priority: 'low' },
          ],
        },
        {
          id: 'doing',
          label: '进行中',
          count: 3,
          cards: [
            {
              id: 't3',
              title: '实现 3D 部门圆桌视图',
              assignee: '前端开发者',
              priority: 'high',
            },
            {
              id: 't4',
              title: '补齐部门成员数据接口',
              assignee: '后端开发者',
              priority: 'high',
            },
          ],
        },
        {
          id: 'review',
          label: '待评审',
          count: 1,
          cards: [
            {
              id: 't6',
              title: '复核渲染管线与性能',
              assignee: '代码评审员',
              priority: 'high',
            },
          ],
        },
      ],
      focus: {
        lane: 'doing',
        laneLabel: '进行中',
        title: '实现 3D 部门圆桌视图',
        assignee: '前端开发者',
        priority: 'high',
      },
      active: [
        { title: '实现 3D 部门圆桌视图', assignee: '前端开发者', priority: 'high' },
        { title: '补齐部门成员数据接口', assignee: '后端开发者', priority: 'high' },
      ],
    });
    expect(textures.whiteboard.title).toBe('共享会话 A');
    expect(textures.whiteboard.badge).toBe('运行中');
    expect(textures.whiteboard.notes.slice(0, 4).map((n) => `${n.text}:${n.sub}`)).toEqual([
      '总:6',
      '运行:3',
      '等待:2',
      '异常:0',
    ]);
    expect(textures.whiteboard.checks.at(-1)).toEqual({ text: '异常 0 项 · 链路健康', done: true });
    expect(textures.whiteboard.chartValues).toHaveLength(3);
    expect(textures.whiteboard.chartValues[0]).toBe(1);
  });

  it('异常非零 / 暂停 / 空数据时给出对应文案与兜底', () => {
    const textures = buildStudioSceneTextures({
      topSummary: {
        title: '团队工作空间',
        memberCount: '0 成员',
        onlineCount: '0 在线',
        status: '已暂停',
      },
      metricCards: [],
      footerStats: [],
      activityStats: {},
      agents: [],
      runtimeStatus: 'paused',
    });

    expect(textures.metrics.map((m) => m.value)).toEqual(['0 成员', '—', '—', '已暂停']);
    expect(textures.metrics[3]?.delta).toBe('健康');
    expect(textures.bubbleTitle).toBe('已暂停');
    expect(textures.zzzTitle).toBe('IDLE · 待命中');
    expect(textures.whiteboard.notes).toHaveLength(5);
    expect(textures.whiteboard.checks).toHaveLength(4);
    expect(textures.whiteboard.chartValues.length).toBeGreaterThan(0);
    expect(textures.core.total).toBe(0);
    expect(textures.core.online).toBe(0);
    expect(textures.core.departments.every((d) => d.count === 0)).toBe(true);
    expect(textures.core.tasks.total).toBe(0);
    expect(textures.core.tasks.focus).toBeNull();
    expect(textures.metrics[1]?.sub).toBe('TASK BOARD');

    const failed = buildStudioSceneTextures({
      topSummary: { title: 'T', memberCount: '1 成员', onlineCount: '1 在线', status: '失败' },
      metricCards: [],
      footerStats: [
        { label: '总', value: '2' },
        { label: '运行', value: '0' },
        { label: '等待', value: '1' },
        { label: '异常', value: '1' },
      ],
      activityStats: {},
      agents: [],
      runtimeStatus: 'failed',
    });
    expect(failed.metrics[3]?.delta).toBe('异常 1');
    expect(failed.whiteboard.checks.at(-1)?.done).toBe(false);
  });
});

describe('applyStudioAgentLatestMessages · 流式最新消息增量映射', () => {
  it('只更新有变化的成员对象，未变化成员保持引用；无变化时返回原数组', () => {
    const rosterSlots: StudioRosterSlotLike[] = [
      {
        id: 'executor-frontend',
        layer: 'executor',
        specialty: 'frontend',
        displayName: '前端开发者',
        personaKey: 'executor:frontend',
      },
      {
        id: 'pm1-product-planner',
        layer: 'pm1',
        specialty: 'product-planning',
        displayName: '产品规划师',
        personaKey: 'pm1:product-planning',
      },
    ];
    const layerNodes: StudioLayerNodeLike[] = [
      {
        sessionId: 's-exec',
        roleLayer: 'executor',
        state: 'running',
        displayName: '前端开发者',
        personaKey: 'executor:frontend',
        title: '实现圆桌视图',
      },
      {
        sessionId: 's-pm1',
        roleLayer: 'pm1',
        state: 'running',
        displayName: '产品规划师',
        personaKey: 'pm1:product-planning',
        title: '拆解迭代目标',
      },
    ];
    const base = buildStudioAgents({
      officeAgents: [],
      layerNodes,
      rosterSlots,
      runtimeStatus: 'running',
    });
    const frontBefore = base.find((agent) => agent.id === 'executor:frontend')!;
    const plannerBefore = base.find((agent) => agent.id === 'pm1:product-planning')!;
    expect(frontBefore.latestMessage).toBeUndefined();

    const layerMessages = [
      {
        sessionIds: ['s-exec'],
        layer: 'executor',
        displayName: '前端开发者',
        messages: [],
        streamingMessage: { id: 'st-1', role: 'assistant', content: '正在实现圆桌视图' },
      },
    ];
    const next = applyStudioAgentLatestMessages(base, layerNodes, layerMessages);
    expect(next).not.toBe(base);
    const frontAfter = next.find((agent) => agent.id === 'executor:frontend')!;
    expect(frontAfter).not.toBe(frontBefore);
    expect(frontAfter.latestMessage).toBe('正在实现圆桌视图');
    expect(frontAfter.latestMessageStreaming).toBe(true);
    expect(frontAfter.latestMessageId).toBe('st-1');
    expect(next.find((agent) => agent.id === 'pm1:product-planning')).toBe(plannerBefore);

    // 相同输入再次应用：没有任何变化时保持同一数组引用。
    expect(applyStudioAgentLatestMessages(next, layerNodes, layerMessages)).toBe(next);
  });

  it('同名成员：sessionId / personaKey 精确映射不受影响，按显示名兜底歧义时跳过', () => {
    const rosterSlots: StudioRosterSlotLike[] = [
      {
        id: 'executor-a',
        layer: 'executor',
        specialty: 'custom',
        displayName: '全栈工程师',
        personaKey: 'executor:a',
      },
      {
        id: 'executor-b',
        layer: 'executor',
        specialty: 'custom',
        displayName: '全栈工程师',
        personaKey: 'executor:b',
      },
    ];
    const layerNodes: StudioLayerNodeLike[] = [
      {
        sessionId: 's-a',
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:a',
        displayName: '全栈工程师',
      },
      {
        sessionId: 's-b',
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:b',
        displayName: '全栈工程师',
      },
    ];
    const base = buildStudioAgents({
      officeAgents: [],
      rosterSlots,
      layerNodes,
      runtimeStatus: 'running',
    });
    const next = applyStudioAgentLatestMessages(base, layerNodes, [
      {
        sessionIds: ['s-b'],
        layer: 'executor',
        displayName: '全栈工程师',
        messages: [{ id: 'mb', role: 'assistant', content: 'B 更新' }],
      },
    ]);
    expect(next.find((agent) => agent.id === 'executor:a')?.latestMessage).toBeUndefined();
    expect(next.find((agent) => agent.id === 'executor:b')?.latestMessage).toBe('B 更新');

    // 无 personaKey 的同名节点无法按名字区分：不挂到任意一方。
    const ambiguousNodes: StudioLayerNodeLike[] = [
      { sessionId: 's-x', roleLayer: 'executor', state: 'running', displayName: '全栈工程师' },
    ];
    const ambiguous = applyStudioAgentLatestMessages(base, ambiguousNodes, [
      {
        sessionIds: ['s-x'],
        layer: 'executor',
        displayName: '全栈工程师',
        messages: [{ id: 'mx', role: 'assistant', content: '未知归属' }],
      },
    ]);
    expect(ambiguous).toBe(base);
  });
});

describe('同名成员消歧', () => {
  it('同部门同名成员追加 #N 展示名并保留原始 baseName；不同部门同名不互相影响', () => {
    const rosterSlots: StudioRosterSlotLike[] = [
      {
        id: 'exec-a',
        layer: 'executor',
        specialty: 'custom',
        displayName: '全栈工程师',
        personaKey: 'executor:a',
      },
      {
        id: 'exec-b',
        layer: 'executor',
        specialty: 'custom',
        displayName: '全栈工程师',
        personaKey: 'executor:b',
      },
      {
        id: 'exec-c',
        layer: 'executor',
        specialty: 'custom',
        displayName: '独立角色',
        personaKey: 'executor:c',
      },
      {
        id: 'review-a',
        layer: 'reviewer',
        specialty: 'custom',
        displayName: '全栈工程师',
        personaKey: 'reviewer:a',
      },
    ];
    const agents = buildStudioAgents({
      officeAgents: [],
      rosterSlots,
      runtimeStatus: 'running',
    });
    expect(agents.map((agent) => agent.id)).toEqual([
      'executor:a',
      'executor:b',
      'executor:c',
      'reviewer:a',
    ]);
    expect(agents.map((agent) => agent.name)).toEqual([
      '全栈工程师 #1',
      '全栈工程师 #2',
      '独立角色',
      '全栈工程师',
    ]);
    expect(agents.map((agent) => agent.baseName)).toEqual([
      '全栈工程师',
      '全栈工程师',
      '独立角色',
      '全栈工程师',
    ]);
  });

  it('同名成员的 layerMessages 仅按 sessionId 精确归属，显示名兜底歧义时跳过', () => {
    const rosterSlots: StudioRosterSlotLike[] = [
      {
        id: 'exec-a',
        layer: 'executor',
        specialty: 'custom',
        displayName: '全栈工程师',
        personaKey: 'executor:a',
      },
      {
        id: 'exec-b',
        layer: 'executor',
        specialty: 'custom',
        displayName: '全栈工程师',
        personaKey: 'executor:b',
      },
    ];
    const layerNodes: StudioLayerNodeLike[] = [
      {
        sessionId: 's-a',
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:a',
        displayName: '全栈工程师',
      },
      {
        sessionId: 's-b',
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:b',
        displayName: '全栈工程师',
      },
    ];
    const agents = buildStudioAgents({
      officeAgents: [],
      rosterSlots,
      layerNodes,
      runtimeStatus: 'running',
      layerMessages: [
        {
          sessionIds: ['s-b'],
          layer: 'executor',
          displayName: '全栈工程师',
          messages: [{ id: 'm1', role: 'assistant', content: 'B 的消息' }],
        },
        {
          sessionIds: ['unknown-session'],
          layer: 'executor',
          displayName: '全栈工程师',
          messages: [{ id: 'm2', role: 'assistant', content: '无法归属' }],
        },
      ],
    });
    expect(agents.find((agent) => agent.id === 'executor:a')?.latestMessage).toBeUndefined();
    expect(agents.find((agent) => agent.id === 'executor:b')?.latestMessage).toBe('B 的消息');
  });

  it('同一 personaKey 的并行角色会话各自成为独立成员，已结束会话不额外占座', () => {
    const rosterSlots: StudioRosterSlotLike[] = [
      {
        id: 'executor-frontend',
        layer: 'executor',
        specialty: 'frontend',
        displayName: '前端开发者',
        personaKey: 'executor:frontend',
      },
    ];
    const layerNodes: StudioLayerNodeLike[] = [
      {
        sessionId: 's-1',
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
        title: '任务 1',
        substate: 'implementing',
      },
      {
        sessionId: 's-2',
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
        title: '任务 2',
        substate: 'implementing',
      },
      {
        sessionId: 's-3',
        roleLayer: 'executor',
        state: 'completed',
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
        title: '任务 3',
      },
      {
        sessionId: 's-4',
        roleLayer: 'executor',
        state: 'idle',
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
        title: '任务 4',
      },
    ];
    const agents = buildStudioAgents({
      officeAgents: [],
      rosterSlots,
      layerNodes,
      runtimeStatus: 'running',
      layerMessages: [
        {
          sessionIds: ['s-2'],
          layer: 'executor',
          displayName: '前端开发者',
          messages: [{ id: 'm2', role: 'assistant', content: '会话 2 的消息' }],
        },
      ],
    });
    expect(agents.map((agent) => [agent.id, agent.sessionId, agent.name, agent.status])).toEqual([
      ['executor:frontend', 's-1', '前端开发者 #1', 'working'],
      ['layer:executor:s-2', 's-2', '前端开发者 #2', 'working'],
    ]);
    expect(agents.map((agent) => agent.task)).toEqual(['任务 1', '任务 2']);
    expect(agents.find((agent) => agent.sessionId === 's-2')?.latestMessage).toBe('会话 2 的消息');
    expect(agents.find((agent) => agent.sessionId === 's-1')?.latestMessage).toBeUndefined();
    expect(agents.some((agent) => agent.sessionId === 's-3' || agent.sessionId === 's-4')).toBe(
      false,
    );
  });

  it('已完成的历史并行会话不挤占 16 席容量，运行中的并行角色全部可见', () => {
    const rosterSlots: StudioRosterSlotLike[] = [
      ['frontend', '前端开发者'],
      ['backend', '后端开发者'],
      ['data', '数据工程师'],
      ['workflow', '工作流工程师'],
      ['integration', '集成工程师'],
      ['qa', '测试验证工程师'],
      ['docs', '文档工程师'],
      ['devops', 'DevOps 工程师'],
      ['platform', '平台工程师'],
    ].map(([specialty, displayName]) => ({
      id: `executor-${specialty}`,
      layer: 'executor',
      specialty,
      displayName,
      personaKey: `executor:${specialty}`,
    }));
    const layerNodes: StudioLayerNodeLike[] = [
      ...Array.from({ length: 5 }, (_, index) => ({
        sessionId: `data-done-${index}`,
        roleLayer: 'executor',
        state: 'completed',
        personaKey: 'executor:data',
        displayName: '数据工程师',
        title: '数据工程师',
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        sessionId: `front-done-${index}`,
        roleLayer: 'executor',
        state: 'completed',
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
        title: '前端开发者',
      })),
      ...Array.from({ length: 2 }, (_, index) => ({
        sessionId: `integration-run-${index}`,
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:integration',
        displayName: '集成工程师',
        title: '集成工程师',
        substate: 'implementing',
      })),
      ...Array.from({ length: 3 }, (_, index) => ({
        sessionId: `workflow-run-${index}`,
        roleLayer: 'executor',
        state: 'running',
        personaKey: 'executor:workflow',
        displayName: '工作流工程师',
        title: '工作流工程师',
        substate: 'implementing',
      })),
    ];
    const agents = buildStudioAgents({
      officeAgents: [],
      rosterSlots,
      layerNodes,
      runtimeStatus: 'running',
    });
    expect(agents).toHaveLength(12);
    expect(agents.filter((agent) => agent.name.startsWith('数据工程师'))).toHaveLength(1);
    expect(agents.filter((agent) => agent.name.startsWith('前端开发者'))).toHaveLength(1);
    expect(
      agents
        .filter((agent) => agent.name.startsWith('集成工程师'))
        .map((agent) => [agent.name, agent.status]),
    ).toEqual([
      ['集成工程师 #1', 'working'],
      ['集成工程师 #2', 'working'],
    ]);
    expect(
      agents
        .filter((agent) => agent.name.startsWith('工作流工程师'))
        .map((agent) => [agent.name, agent.status]),
    ).toEqual([
      ['工作流工程师 #1', 'working'],
      ['工作流工程师 #2', 'working'],
      ['工作流工程师 #3', 'working'],
    ]);
  });
});
