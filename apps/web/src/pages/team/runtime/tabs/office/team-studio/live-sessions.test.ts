import { describe, expect, it } from 'vitest';
import { buildLiveSessions, buildMemberSessions, filterLiveSessions } from './live-sessions.js';
import type { StudioLayerMessageLike, StudioLayerNodeLike } from './types.js';

const NODES: StudioLayerNodeLike[] = [
  {
    sessionId: 's-front',
    roleLayer: 'executor',
    state: 'running',
    displayName: '前端开发者',
    personaKey: 'executor:frontend',
    title: '实现会话筛选器',
    substate: 'implementing',
  },
  {
    sessionId: 's-plan',
    roleLayer: 'pm1',
    state: 'pending',
    displayName: '产品规划师',
    title: '拆解迭代目标',
    substate: 'drafting_plan',
  },
  {
    sessionId: 's-done',
    roleLayer: 'reviewer',
    state: 'completed',
    displayName: '代码评审员',
    title: '复核渲染管线',
  },
];

const MESSAGES: StudioLayerMessageLike[] = [
  {
    sessionIds: ['s-front'],
    layer: 'executor',
    displayName: '前端开发者',
    messages: [
      { id: 'm1', role: 'user', content: '开始实现' },
      { id: 'm2', role: 'assistant', content: '已完成布局骨架' },
    ],
    streamingMessage: { id: 'st1', role: 'assistant', content: '正在接入实时渲染面板' },
  },
  {
    sessionIds: ['s-plan'],
    layer: 'pm1',
    displayName: '产品规划师',
    messages: [{ id: 'p1', role: 'assistant', content: '已拆解 3 个任务' }],
  },
  {
    sessionIds: ['s-done'],
    layer: 'reviewer',
    displayName: '代码评审员',
    messages: [{ id: 'r1', role: 'assistant', content: '评审完成，无阻塞' }],
    lifecycle: 'completed',
  },
];

describe('live-sessions · 活跃会话装配与筛选', () => {
  it('合并 layerNodes 与 layerMessages：状态 / 流式 / 动作 / 最近消息', () => {
    const sessions = buildLiveSessions({
      layerNodes: NODES,
      layerMessages: MESSAGES,
      agents: [
        { id: 'executor:frontend', progress: 72, action: '实现中' },
        { id: 'pm1:product-planning', progress: 40 },
      ],
    });
    expect(sessions.map((s) => s.sessionId)).toEqual(['s-front', 's-plan', 's-done']);
    const front = sessions[0]!;
    expect(front.name).toBe('前端开发者');
    expect(front.layerLabel).toBe('执行层');
    expect(front.stateLabel).toBe('工作中');
    expect(front.active).toBe(true);
    expect(front.streaming).toBe(true);
    expect(front.actionLabel).toBeTruthy();
    expect(front.progress).toBe(72);
    expect(front.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'st1']);
    expect(front.messages.at(-1)?.streaming).toBe(true);
    expect(front.latestText).toContain('正在接入实时渲染面板');

    const plan = sessions[1]!;
    expect(plan.active).toBe(true);
    expect(plan.streaming).toBe(false);
    expect(plan.latestText).toContain('已拆解 3 个任务');
    expect(plan.progress).toBeGreaterThan(0);

    const done = sessions[2]!;
    expect(done.active).toBe(false);
    expect(done.stateLabel).toBe('已完成');
    expect(done.latestText).toContain('评审完成');
  });

  it('layerMessages 中存在但 layerNodes 尚未收录的会话也会进入列表', () => {
    const sessions = buildLiveSessions({
      layerNodes: [],
      layerMessages: [
        {
          sessionIds: ['s-extra'],
          layer: 'tester',
          displayName: '质量测试',
          messages: [],
          streamingMessage: { id: 'st', role: 'assistant', content: '正在回归验证' },
        },
      ],
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.sessionId).toBe('s-extra');
    expect(sessions[0]?.layerLabel).toBe('测试层');
    expect(sessions[0]?.active).toBe(true);
    expect(sessions[0]?.streaming).toBe(true);
  });

  it('filterLiveSessions：默认仅活跃，支持关键词与全部范围筛选', () => {
    const sessions = buildLiveSessions({ layerNodes: NODES, layerMessages: MESSAGES });
    expect(filterLiveSessions(sessions).map((s) => s.sessionId)).toEqual(['s-front', 's-plan']);
    expect(filterLiveSessions(sessions, { query: '规划' }).map((s) => s.sessionId)).toEqual([
      's-plan',
    ]);
    expect(filterLiveSessions(sessions, { query: '实时渲染' }).map((s) => s.sessionId)).toEqual([
      's-front',
    ]);
    expect(
      filterLiveSessions(sessions, { scope: 'all', query: '评审' }).map((s) => s.sessionId),
    ).toEqual(['s-done']);
    expect(filterLiveSessions(sessions, { query: '不存在' })).toEqual([]);
  });

  it('同层同名会话追加 #N 序号；不同层同名不互相影响', () => {
    const sessions = buildLiveSessions({
      layerNodes: [
        {
          sessionId: 's1',
          roleLayer: 'executor',
          state: 'running',
          displayName: '前端开发者',
        },
        {
          sessionId: 's2',
          roleLayer: 'executor',
          state: 'pending',
          displayName: '前端开发者',
        },
        {
          sessionId: 's3',
          roleLayer: 'reviewer',
          state: 'running',
          displayName: '前端开发者',
        },
      ],
      layerMessages: [],
    });
    expect(sessions.map((session) => [session.sessionId, session.name])).toEqual([
      ['s1', '前端开发者 #1'],
      ['s3', '前端开发者'],
      ['s2', '前端开发者 #2'],
    ]);
  });
});

describe('buildMemberSessions · 成员关联会话', () => {
  it('按 personaKey 匹配成员会话，只返回会话元数据（消息由会话视图自行加载）', () => {
    const sessions = buildMemberSessions({
      agent: { id: 'executor:frontend', name: '前端开发者', department: 'executor' },
      layerNodes: NODES,
      layerMessages: MESSAGES,
    });
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(session.sessionId).toBe('s-front');
    expect(session.layerLabel).toBe('执行层');
    expect(session.title).toBe('实现会话筛选器');
    expect(session.state).toBe('running');
    expect(session.stateLabel).toBe('工作中');
    expect(session.streaming).toBe(true);
    expect(session.active).toBe(true);
    expect('messages' in session).toBe(false);

    // 不传 layerMessages 时仍能按节点匹配，且不携带消息 / 流式快照。
    const nodeOnly = buildMemberSessions({
      agent: { id: 'executor:frontend', name: '前端开发者', department: 'executor' },
      layerNodes: NODES,
    });
    expect(nodeOnly.map((item) => item.sessionId)).toEqual(['s-front']);
    expect(nodeOnly[0]?.streaming).toBe(false);
  });

  it('无 personaKey 时按显示名 + 部门兜底；未关联会话的成员返回空列表', () => {
    const nodes: StudioLayerNodeLike[] = [
      {
        sessionId: 's-plan',
        roleLayer: 'pm1',
        state: 'running',
        displayName: '产品规划师',
        title: '拆解迭代目标',
      },
    ];
    const messages: StudioLayerMessageLike[] = [
      {
        sessionIds: ['s-plan'],
        layer: 'pm1',
        displayName: '产品规划师',
        messages: [{ id: 'p1', role: 'assistant', content: '已拆解 3 个任务' }],
      },
    ];
    const sessions = buildMemberSessions({
      agent: { id: 'roster:pm1:product-planner', name: '产品规划师', department: 'pm1' },
      layerNodes: nodes,
      layerMessages: messages,
    });
    expect(sessions.map((s) => s.sessionId)).toEqual(['s-plan']);
    expect(sessions[0]?.title).toBe('拆解迭代目标');

    // 只有 layerMessages（层级节点尚未同步）时也能兜底发现会话。
    const fromMessages = buildMemberSessions({
      agent: { id: 'roster:pm1:product-planner', name: '产品规划师', department: 'pm1' },
      layerNodes: [],
      layerMessages: messages,
    });
    expect(fromMessages.map((s) => s.sessionId)).toEqual(['s-plan']);

    // 部门不匹配 / 未知名 / 未选中成员时不误挂会话。
    expect(
      buildMemberSessions({
        agent: { id: 'x', name: '产品规划师', department: 'executor' },
        layerNodes: nodes,
        layerMessages: messages,
      }),
    ).toEqual([]);
    expect(
      buildMemberSessions({
        agent: { id: 'missing', name: '不存在' },
        layerNodes: nodes,
        layerMessages: messages,
      }),
    ).toEqual([]);
    expect(
      buildMemberSessions({ agent: null, layerNodes: nodes, layerMessages: messages }),
    ).toEqual([]);
  });

  it('同部门多个同名成员时按显示名兜底不误挂他人会话；baseName 在唯一匹配时仍可兜底', () => {
    const nodes: StudioLayerNodeLike[] = [
      {
        sessionId: 's-a',
        roleLayer: 'executor',
        state: 'running',
        displayName: '全栈工程师',
        personaKey: 'executor:a',
        title: 'A 任务',
      },
      {
        sessionId: 's-b',
        roleLayer: 'executor',
        state: 'running',
        displayName: '全栈工程师',
        personaKey: 'executor:b',
        title: 'B 任务',
      },
    ];
    expect(
      buildMemberSessions({
        agent: {
          id: 'roster:executor:a',
          name: '全栈工程师 #1',
          baseName: '全栈工程师',
          department: 'executor',
        },
        layerNodes: nodes,
      }),
    ).toEqual([]);

    const single = [nodes[0]!];
    expect(
      buildMemberSessions({
        agent: {
          id: 'roster:executor:a',
          name: '全栈工程师',
          baseName: '全栈工程师',
          department: 'executor',
        },
        layerNodes: single,
      }).map((session) => session.sessionId),
    ).toEqual(['s-a']);

    // 多个节点共享同一 personaKey 时属于同一成员（与 buildStudioAgents 合并语义一致）。
    const samePersona: StudioLayerNodeLike[] = [
      { ...nodes[0]!, sessionId: 's-a2' },
      { ...nodes[0]!, sessionId: 's-a3' },
    ];
    expect(
      buildMemberSessions({
        agent: {
          id: 'roster:executor:a',
          name: '全栈工程师',
          baseName: '全栈工程师',
          department: 'executor',
        },
        layerNodes: samePersona,
      }).map((session) => session.sessionId),
    ).toEqual(['s-a2', 's-a3']);

    // 无 personaKey 的层级节点扩展成员按 `layer:<department>:<sessionId>` 精确匹配自身会话，
    // 即使同部门存在同名成员也不会误挂。
    const noPersonaNodes: StudioLayerNodeLike[] = [
      { sessionId: 's-a', roleLayer: 'executor', state: 'running', displayName: '全栈工程师' },
      { sessionId: 's-b', roleLayer: 'executor', state: 'running', displayName: '全栈工程师' },
    ];
    expect(
      buildMemberSessions({
        agent: {
          id: 'layer:executor:s-b',
          name: '全栈工程师 #2',
          baseName: '全栈工程师',
          department: 'executor',
        },
        layerNodes: noPersonaNodes,
      }).map((session) => session.sessionId),
    ).toEqual(['s-b']);
  });

  it('同一成员的多个同名会话在列表展示名上追加 #N 序号', () => {
    const layerNodes: StudioLayerNodeLike[] = ['s-1', 's-2', 's-3', 's-4'].map((sessionId) => ({
      sessionId,
      roleLayer: 'executor',
      state: 'running',
      displayName: '数据工程师',
      personaKey: 'executor:data',
      title: '数据工程师',
    }));
    const sessions = buildMemberSessions({
      agent: { id: 'executor:data', name: '数据工程师', department: 'executor' },
      layerNodes,
    });
    expect(sessions.map((session) => session.label)).toEqual([
      '数据工程师 #1',
      '数据工程师 #2',
      '数据工程师 #3',
      '数据工程师 #4',
    ]);
    // 原始 title / name 保留，展示层通过 label 消费。
    expect(sessions.every((session) => session.title === '数据工程师')).toBe(true);
    expect(sessions.every((session) => session.name === '数据工程师')).toBe(true);
  });

  it('历史同名会话的展示名避开已由成员占用的序号', () => {
    const sessions = buildLiveSessions({
      layerNodes: [
        {
          sessionId: 's-run-1',
          roleLayer: 'executor',
          state: 'running',
          displayName: '集成工程师',
          personaKey: 'executor:integration',
        },
        {
          sessionId: 's-run-2',
          roleLayer: 'executor',
          state: 'running',
          displayName: '集成工程师',
          personaKey: 'executor:integration',
        },
        {
          sessionId: 's-done-1',
          roleLayer: 'executor',
          state: 'completed',
          displayName: '集成工程师',
          personaKey: 'executor:integration',
        },
        {
          sessionId: 's-done-2',
          roleLayer: 'executor',
          state: 'completed',
          displayName: '集成工程师',
          personaKey: 'executor:integration',
        },
      ],
      layerMessages: [],
      agents: [
        { id: 'executor:integration', sessionId: 's-run-1', name: '集成工程师 #1' },
        { id: 'layer:executor:s-run-2', sessionId: 's-run-2', name: '集成工程师 #2' },
      ],
    });
    expect(
      Object.fromEntries(sessions.map((session) => [session.sessionId, session.name])),
    ).toEqual({
      's-run-1': '集成工程师 #1',
      's-run-2': '集成工程师 #2',
      's-done-1': '集成工程师 #3',
      's-done-2': '集成工程师 #4',
    });
  });

  it('同一 personaKey 的并行会话：活跃会话按层同名消歧，成员会话按 sessionId 精确归属', () => {
    const nodes: StudioLayerNodeLike[] = [
      {
        sessionId: 's-1',
        roleLayer: 'executor',
        state: 'running',
        displayName: '前端开发者',
        personaKey: 'executor:frontend',
        title: '前端开发者',
      },
      {
        sessionId: 's-2',
        roleLayer: 'executor',
        state: 'running',
        displayName: '前端开发者',
        personaKey: 'executor:frontend',
        title: '前端开发者',
      },
    ];
    const live = buildLiveSessions({
      layerNodes: nodes,
      layerMessages: [],
      agents: [
        {
          id: 'executor:frontend',
          sessionId: 's-1',
          name: '前端开发者 #1',
          progress: 10,
        },
        { id: 'layer:executor:s-2', sessionId: 's-2', name: '前端开发者 #2', progress: 90 },
      ],
    });
    expect(live.map((session) => [session.sessionId, session.name, session.progress])).toEqual([
      ['s-1', '前端开发者 #1', 10],
      ['s-2', '前端开发者 #2', 90],
    ]);

    const first = buildMemberSessions({
      agent: {
        id: 'executor:frontend',
        sessionId: 's-1',
        name: '前端开发者 #1',
        baseName: '前端开发者',
        department: 'executor',
      },
      layerNodes: nodes,
    });
    const second = buildMemberSessions({
      agent: {
        id: 'layer:executor:s-2',
        sessionId: 's-2',
        name: '前端开发者 #2',
        baseName: '前端开发者',
        department: 'executor',
      },
      layerNodes: nodes,
    });
    expect(first.map((session) => session.sessionId)).toEqual(['s-1']);
    expect(second.map((session) => session.sessionId)).toEqual(['s-2']);
  });
});
