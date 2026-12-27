import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../../../../components/conversation-runtime/messages/support.js';
import type { HandoffEntry, LayerNode } from '../../../../../stores/team/team-events.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import type { AgentTeamsSidebarTeam, AgentTeamsTaskLane } from '../../data/team-runtime-types.js';
import type { TeamDynamicEntry } from './team-dynamic-events.js';
import { getWorkflowLayer } from './team-workflow-canvas-model.js';
import {
  WORKFLOW_BOARD_TONES,
  buildTeamWorkflowBoardModel,
  filterWorkflowBoardEntries,
} from './team-workflow-board-model.js';

function handoff(overrides: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    fromRoleLayer: 'reception',
    id: 'handoff-1',
    state: 'completed',
    toRoleLayer: 'pm1',
    updatedAt: 1_000,
    ...overrides,
  };
}

function entry(overrides: Partial<TeamDynamicEntry> = {}): TeamDynamicEntry {
  return {
    count: 1,
    eventLabel: '会话更新',
    id: 'entry-1',
    layer: 'pm1',
    layerLabel: '规划',
    summary: '摘要',
    timeLabel: '10:00',
    title: '动态标题',
    tone: 'info',
    ...overrides,
  };
}

function chatMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    content: '消息内容',
    createdAt: 1_700_000_000_000,
    id: 'msg-1',
    role: 'assistant',
    ...overrides,
  };
}

function layerMessages(overrides: Partial<LayerMessages> = {}): LayerMessages {
  return {
    isActive: false,
    layer: 'pm1',
    messages: [],
    sessionIds: ['session-1'],
    ...overrides,
  };
}

const SELECTED_TEAM_FAILED: AgentTeamsSidebarTeam = {
  id: 'team-1',
  status: 'failed',
  subtitle: '',
  taskFailed: 3,
  title: '测试团队',
};

function lane(
  id: AgentTeamsTaskLane['id'],
  cards: { id: string; title: string; assignee: string }[],
): AgentTeamsTaskLane {
  return {
    id,
    title: id,
    cards: cards.map((card) => ({
      assignee: card.assignee,
      assigneeAccent: 'sky',
      description: '',
      id: card.id,
      priority: 'medium' as const,
      tags: [],
      title: card.title,
    })),
  };
}

describe('team-workflow-board-model · 层级卡片', () => {
  it('按固定六层输出卡片并带层级色调与默认状态', () => {
    const model = buildTeamWorkflowBoardModel({ entries: [], selectedTeam: null });

    expect(model.layers.map((card) => card.layer)).toEqual([
      'reception',
      'pm1',
      'pm2',
      'executor',
      'tester',
      'reviewer',
    ]);
    expect(model.layers.every((card) => card.status === 'idle')).toBe(true);
    expect(model.layers.map((card) => card.tone)).toEqual([
      WORKFLOW_BOARD_TONES.reception,
      WORKFLOW_BOARD_TONES.pm1,
      WORKFLOW_BOARD_TONES.pm2,
      WORKFLOW_BOARD_TONES.executor,
      WORKFLOW_BOARD_TONES.tester,
      WORKFLOW_BOARD_TONES.reviewer,
    ]);
    expect(model.totalFailed).toBe(0);
    expect(model.failedLayerId).toBeNull();
  });

  it('层级消息优先取真实 LayerMessages：多实例合并、流式标记实时、作者回退层级名', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      layerMessages: [
        layerMessages({
          displayName: '规划师 A',
          messages: [
            chatMessage({ content: '请拆解需求', id: 'u1', role: 'user' }),
            chatMessage({ content: '已拆成三项任务', id: 'a1' }),
          ],
          sessionIds: ['session-a'],
        }),
        layerMessages({
          displayName: null,
          messages: [chatMessage({ content: '正在补充验收标准', id: 'a2', status: 'streaming' })],
          sessionIds: ['session-b'],
          streamingMessage: chatMessage({ content: '还在生成中', id: 'live-1' }),
        }),
      ],
    });
    const pm1 = model.layers.find((card) => card.layer === 'pm1');

    expect(pm1).toBeDefined();
    expect(pm1?.messageCount).toBe(4);
    expect(pm1?.messages.map((message) => message.id)).toEqual([
      'session-a-u1',
      'session-a-a1',
      'session-b-a2',
      'streaming-session-b',
    ]);
    expect(pm1?.messages[0]).toMatchObject({
      author: '你',
      role: 'user',
      tag: '提问',
      text: '请拆解需求',
    });
    expect(pm1?.messages[1]).toMatchObject({ author: '规划师 A', role: 'agent', tag: '消息' });
    expect(pm1?.messages[2]).toMatchObject({ live: true, tag: '实时' });
    expect(pm1?.messages[3]).toMatchObject({
      author: getWorkflowLayer('pm1').label,
      live: true,
      tag: '实时',
      text: '还在生成中',
    });
    // 其它层级不受影响，回退为空消息
    expect(model.layers.find((card) => card.layer === 'tester')?.messages).toHaveLength(0);
  });

  it('无层级消息时回退到该层动态摘要（最多两条，标签为动态）', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [
        entry({ id: 'e1', summary: '第一条' }),
        entry({ id: 'e2', summary: '第二条' }),
        entry({ id: 'e3', summary: '第三条' }),
        entry({ id: 'e4', layer: 'executor', layerLabel: '执行', summary: '执行动态' }),
      ],
      selectedTeam: null,
    });
    const pm1 = model.layers.find((card) => card.layer === 'pm1');

    expect(pm1?.messages).toHaveLength(2);
    expect(pm1?.messages.every((message) => message.tag === '动态')).toBe(true);
    expect(pm1?.messages.every((message) => message.author === getWorkflowLayer('pm1').label)).toBe(
      true,
    );
    expect(pm1?.messages.map((message) => message.id)).toEqual(['entry-e2', 'entry-e1']);
    expect(pm1?.messages[0]?.text).toContain('动态标题 · 第二条');
  });

  it('层级消息超过 20 条时只保留末尾 20 条，但 messageCount 记录总数', () => {
    const many = Array.from({ length: 25 }, (_, index) =>
      chatMessage({ content: `第 ${index + 1} 条`, id: `m${index + 1}` }),
    );
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      layerMessages: [layerMessages({ messages: many })],
    });
    const pm1 = model.layers.find((card) => card.layer === 'pm1');

    expect(pm1?.messages).toHaveLength(20);
    expect(pm1?.messages[0]?.id).toBe('session-1-m6');
    expect(pm1?.messages[19]?.id).toBe('session-1-m25');
    expect(pm1?.messageCount).toBe(25);
  });
});

describe('team-workflow-board-model · 层级诊断与执行明细', () => {
  it('失败 handoff 只归属 toRoleLayer 对应层级，可关闭项只给该层', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      handoffs: [],
      failedHandoffs: [
        handoff({
          dismissableFailure: true,
          failureReason: '测试阶段环境不可用',
          fromRoleLayer: 'executor',
          id: 'fail-tester',
          state: 'failed',
          toRoleLayer: 'tester',
        }),
        handoff({
          dismissableFailure: false,
          failureReason: '规划阶段失败',
          fromRoleLayer: 'reception',
          id: 'fail-pm1',
          state: 'failed',
          toRoleLayer: 'pm1',
        }),
      ],
      selectedTeam: null,
    });
    const tester = model.layers.find((card) => card.layer === 'tester');
    const pm1 = model.layers.find((card) => card.layer === 'pm1');
    const reviewer = model.layers.find((card) => card.layer === 'reviewer');

    expect(model.totalFailed).toBe(2);
    expect(model.failedLayerId).toBe('pm1');
    expect(tester?.status).toBe('failed');
    expect(tester?.diagnostics.count).toBe(1);
    expect(tester?.diagnostics.items.map((item) => item.handoffId)).toEqual(['fail-tester']);
    expect(tester?.diagnostics.dismissableIds).toEqual(['fail-tester']);
    expect(pm1?.diagnostics.count).toBe(1);
    expect(pm1?.diagnostics.dismissableIds).toEqual([]);
    expect(pm1?.statusText).toBe('阻塞 · 1 项失败');
    expect(reviewer?.diagnostics.count).toBe(0);
  });

  it('会话级失败（仅 team.taskFailed）挂到规划层并保留 session-level 诊断分组', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      failedHandoffs: [],
      selectedTeam: SELECTED_TEAM_FAILED,
    });
    const pm1 = model.layers.find((card) => card.layer === 'pm1');
    const tester = model.layers.find((card) => card.layer === 'tester');

    expect(model.totalFailed).toBe(3);
    expect(model.failedLayerId).toBeNull();
    expect(pm1?.status).toBe('failed');
    expect(pm1?.statusText).toBe('阻塞 · 3 项失败');
    expect(pm1?.failureCount).toBe(3);
    expect(pm1?.diagnostics.count).toBe(3);
    expect(pm1?.diagnostics.groups).toHaveLength(1);
    expect(pm1?.diagnostics.items[0]?.handoffId).toBe('session-level');
    expect(pm1?.diagnostics.items[0]?.message).toContain('3 个任务执行失败');
    expect(pm1?.diagnostics.dismissableIds).toEqual([]);
    expect(tester?.diagnostics.count).toBe(0);
    expect(tester?.status).not.toBe('failed');
  });

  it('执行层明细取任务看板：review→完成、doing→进行中、todo→等待', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      taskLanes: [
        lane('todo', [{ id: 't1', title: '补齐单元测试', assignee: '测试员' }]),
        lane('doing', [{ id: 't2', title: '实现画布拖拽', assignee: '前端' }]),
        lane('review', [{ id: 't3', title: '复核样式', assignee: '设计' }]),
      ],
    });
    const executor = model.layers.find((card) => card.layer === 'executor');

    expect(executor?.details).toHaveLength(3);
    expect(executor?.details.map((row) => row.id)).toEqual(['task-t1', 'task-t2', 'task-t3']);
    expect(executor?.details.map((row) => row.status)).toEqual(['waiting', 'running', 'done']);
    expect(executor?.details[0]).toMatchObject({ label: '补齐单元测试', meta: '测试员' });
    expect(executor?.details[1]?.progress).toBe(60);
    expect(executor?.details[2]?.progress).toBe(100);
  });

  it('非执行层明细取指向该层的 handoff（按更新时间倒序，最多 4 条）', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      handoffs: [
        handoff({ id: 'h1', summary: '旧交接', toRoleLayer: 'tester', updatedAt: 100 }),
        handoff({
          id: 'h2',
          summary: '新交接',
          state: 'running',
          toRoleLayer: 'tester',
          updatedAt: 300,
        }),
        handoff({
          id: 'h3',
          summary: '进行中交接',
          state: 'claimed',
          toRoleLayer: 'tester',
          updatedAt: 200,
        }),
        handoff({
          id: 'h4',
          summary: '等待交接',
          state: 'pending',
          toRoleLayer: 'tester',
          updatedAt: 150,
        }),
        handoff({
          id: 'h5',
          summary: '失败交接',
          state: 'failed',
          toRoleLayer: 'tester',
          updatedAt: 120,
        }),
        handoff({ id: 'h6', summary: '最早交接', toRoleLayer: 'tester', updatedAt: 50 }),
      ],
    });
    const tester = model.layers.find((card) => card.layer === 'tester');

    expect(tester?.details.map((row) => row.id)).toEqual([
      'handoff-h2',
      'handoff-h3',
      'handoff-h4',
      'handoff-h5',
    ]);
    expect(tester?.details.map((row) => row.status)).toEqual([
      'running',
      'running',
      'waiting',
      'failed',
    ]);
  });

  it('无 handoff 与任务卡片时执行明细回退到该层动态，并按 tone 映射状态', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [
        entry({ id: 'e1', layer: 'pm2', layerLabel: '管控', tone: 'success', summary: '完成' }),
        entry({ id: 'e2', layer: 'pm2', layerLabel: '管控', tone: 'danger', summary: '失败' }),
      ],
      selectedTeam: null,
    });
    const pm2 = model.layers.find((card) => card.layer === 'pm2');

    expect(pm2?.details).toHaveLength(2);
    expect(pm2?.details.map((row) => row.id)).toEqual(['entry-e2', 'entry-e1']);
    expect(pm2?.details.map((row) => row.status)).toEqual(['failed', 'done']);
  });
});

describe('team-workflow-board-model · 层级成员', () => {
  function layerNode(overrides: Partial<LayerNode> = {}): LayerNode {
    return {
      parentSessionId: 'root',
      roleLayer: 'executor',
      sessionId: 'session-1',
      state: 'running',
      ...overrides,
    };
  }

  it('无编制时按会话汇总成员，活跃优先并给出活跃数', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      layerNodes: [
        layerNode({
          sessionId: 's-done',
          roleLayer: 'executor',
          state: 'completed',
          displayName: '后端开发者',
        }),
        layerNode({
          sessionId: 's-run',
          roleLayer: 'executor',
          state: 'running',
          displayName: '前端开发者',
          title: '实现画布拖拽',
        }),
        layerNode({
          sessionId: 's-pending',
          roleLayer: 'executor',
          state: 'pending',
          title: '补齐回归测试',
        }),
        layerNode({
          sessionId: 's-pm1',
          roleLayer: 'pm1',
          state: 'claimed',
          displayName: '产品规划师',
        }),
        layerNode({
          sessionId: 's-user',
          roleLayer: 'user',
          state: 'running',
          displayName: '用户',
        }),
      ],
    });
    const executor = model.layers.find((card) => card.layer === 'executor');

    expect(executor?.members.map((member) => member.name)).toEqual([
      '前端开发者',
      '补齐回归测试',
      '后端开发者',
    ]);
    expect(executor?.members.map((member) => member.state)).toEqual([
      'running',
      'pending',
      'completed',
    ]);
    // 等待接手属于排队态，不计入活跃
    expect(executor?.activeMemberCount).toBe(1);
    expect(executor?.members[0]).toMatchObject({
      active: true,
      stateLabel: '执行中',
      title: '实现画布拖拽',
      sessionCount: 1,
      sessionIds: ['s-run'],
    });
    expect(executor?.members[1]?.active).toBe(false);
    expect(executor?.members[2]?.active).toBe(false);

    const pm1 = model.layers.find((card) => card.layer === 'pm1');
    expect(pm1?.members).toHaveLength(1);
    expect(pm1?.activeMemberCount).toBe(1);

    const tester = model.layers.find((card) => card.layer === 'tester');
    expect(tester?.members).toEqual([]);
    expect(tester?.activeMemberCount).toBe(0);
  });

  it('把会话实例的 LayerMessages 归到成员名下，合并同成员多会话并保留流式消息', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      rosterSlots: [
        {
          id: 'slot-fe',
          layer: 'executor',
          displayName: '前端开发者',
          specialty: 'frontend',
          personaKey: 'fe',
        },
        {
          id: 'slot-docs',
          layer: 'executor',
          displayName: '文档开发者',
          specialty: 'docs',
          personaKey: 'docs',
        },
      ],
      layerNodes: [
        layerNode({
          sessionId: 's-fe-1',
          state: 'completed',
          displayName: '前端开发者',
          personaKey: 'fe',
        }),
        layerNode({
          sessionId: 's-fe-2',
          state: 'running',
          displayName: '前端开发者',
          personaKey: 'fe',
        }),
        layerNode({ sessionId: 's-extra', state: 'running', displayName: '测试开发者' }),
      ],
      layerMessages: [
        layerMessages({
          layer: 'executor',
          displayName: '前端开发者',
          sessionIds: ['s-fe-1'],
          messages: [
            chatMessage({
              id: 'm1',
              role: 'user',
              content: '实现登录页',
              createdAt: 1_700_000_000_000,
            }),
            chatMessage({
              id: 'm2',
              role: 'assistant',
              content: '登录页已完成',
              createdAt: 1_700_000_001_000,
            }),
          ],
        }),
        layerMessages({
          layer: 'executor',
          displayName: '前端开发者',
          sessionIds: ['s-fe-2'],
          messages: [
            chatMessage({
              id: 'm3',
              role: 'assistant',
              content: '开始处理画布成员架',
              createdAt: 1_700_000_002_000,
            }),
          ],
          streamingMessage: chatMessage({
            id: 'st',
            role: 'assistant',
            content: '正在实时输出…',
            createdAt: 1_700_000_003_000,
          }),
        }),
        layerMessages({
          layer: 'executor',
          displayName: '测试开发者',
          sessionIds: ['s-extra'],
          messages: [
            chatMessage({
              id: 'm4',
              role: 'assistant',
              content: '补齐验收用例',
              createdAt: 1_700_000_004_000,
            }),
          ],
        }),
      ],
    });
    const executor = model.layers.find((card) => card.layer === 'executor');
    const fe = executor?.members.find((member) => member.name === '前端开发者');
    expect(fe?.messages.map((message) => message.text)).toEqual([
      '实现登录页',
      '登录页已完成',
      '开始处理画布成员架',
      '正在实时输出…',
    ]);
    expect(fe?.messageCount).toBe(4);
    expect(fe?.streaming).toBe(true);
    expect(fe?.messages.at(-1)).toMatchObject({ live: true, tag: '实时' });
    expect(fe?.messages[0]).toMatchObject({ author: '你', role: 'user', tag: '提问' });
    expect(fe?.messages[1]).toMatchObject({ author: '前端开发者', role: 'agent', tag: '消息' });

    const docs = executor?.members.find((member) => member.name === '文档开发者');
    expect(docs?.messages).toEqual([]);
    expect(docs?.messageCount).toBe(0);
    expect(docs?.streaming).toBe(false);

    const extra = executor?.members.find((member) => member.name === '测试开发者');
    expect(extra?.messages.map((message) => message.text)).toEqual(['补齐验收用例']);
    expect(extra?.streaming).toBe(false);
  });

  it('团队编制为权威成员名单：按 personaKey 合并会话，未命中编制的会话作为额外成员', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      rosterSlots: [
        {
          id: 'slot-fe',
          layer: 'executor',
          displayName: '前端开发者',
          specialty: 'frontend',
          personaKey: 'fe',
        },
        {
          id: 'slot-be',
          layer: 'executor',
          displayName: '后端开发者',
          specialty: 'backend',
          personaKey: 'be',
        },
        {
          id: 'slot-docs',
          layer: 'executor',
          displayName: '文档开发者',
          specialty: 'docs',
          personaKey: 'docs',
        },
        {
          id: 'slot-pm',
          layer: 'pm1',
          displayName: '产品规划师',
          specialty: 'product-planning',
          personaKey: 'pm',
        },
        {
          id: 'slot-unknown',
          layer: 'user',
          displayName: '观察者',
          specialty: 'custom',
          personaKey: 'watcher',
        },
      ],
      layerNodes: [
        layerNode({
          sessionId: 's-fe-1',
          state: 'completed',
          displayName: '前端开发者',
          personaKey: 'fe',
        }),
        layerNode({
          sessionId: 's-fe-2',
          state: 'running',
          displayName: '前端开发者',
          title: '实现画布拖拽',
          personaKey: 'fe',
        }),
        layerNode({
          sessionId: 's-be',
          state: 'pending',
          displayName: '后端开发者',
          personaKey: 'be',
        }),
        layerNode({ sessionId: 's-extra', state: 'running', displayName: '测试开发者' }),
        layerNode({
          sessionId: 's-pm',
          roleLayer: 'pm1',
          state: 'claimed',
          displayName: '产品规划师',
          personaKey: 'pm',
        }),
      ],
    });
    const executor = model.layers.find((card) => card.layer === 'executor');

    // 活跃优先：前端开发者（running）→ 测试开发者（running，额外成员）→ 后端开发者（pending）→ 文档开发者（待命）
    expect(executor?.members.map((member) => member.name)).toEqual([
      '前端开发者',
      '测试开发者',
      '后端开发者',
      '文档开发者',
    ]);
    expect(executor?.activeMemberCount).toBe(2);
    expect(executor?.members[0]).toMatchObject({
      active: true,
      role: '前端',
      state: 'running',
      sessionCount: 2,
      sessionIds: ['s-fe-1', 's-fe-2'],
      title: '实现画布拖拽',
    });
    expect(executor?.members[1]).toMatchObject({ active: true, role: null, sessionCount: 1 });
    expect(executor?.members[2]).toMatchObject({ state: 'pending', role: '后端', active: false });
    expect(executor?.members[3]).toMatchObject({
      state: 'idle',
      stateLabel: '待命',
      role: '文档',
      active: false,
      sessionCount: 0,
    });

    const pm1 = model.layers.find((card) => card.layer === 'pm1');
    expect(pm1?.members.map((member) => member.name)).toEqual(['产品规划师']);
    expect(pm1?.members[0]).toMatchObject({
      role: '产品规划',
      state: 'claimed',
      active: true,
      sessionCount: 1,
    });
    // 未知层级编制（user）不会落入任何工作流层级
    expect(
      model.layers.every((card) => card.members.every((member) => member.name !== '观察者')),
    ).toBe(true);
  });
});

describe('team-workflow-board-model · 动态筛选', () => {
  it('all 返回副本，按层级过滤只保留可解析到该层的动态', () => {
    const entries = [
      entry({ id: 'e1', layer: 'pm1' }),
      entry({ id: 'e2', layer: 'executor', layerLabel: '执行' }),
      entry({ id: 'e3', layer: null, layerLabel: '未知' }),
    ];

    const all = filterWorkflowBoardEntries(entries, 'all');
    expect(all).toEqual(entries);
    expect(all).not.toBe(entries);
    expect(filterWorkflowBoardEntries(entries, 'pm1').map((item) => item.id)).toEqual(['e1']);
    expect(filterWorkflowBoardEntries(entries, 'executor').map((item) => item.id)).toEqual(['e2']);
    expect(filterWorkflowBoardEntries(entries, 'reviewer')).toEqual([]);
  });
});

describe('team-workflow-board-model · 测试层可视化', () => {
  it('executor:qa 编制与运行会话归入测试层，不混入执行层', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      rosterSlots: [
        {
          id: 'slot-qa',
          layer: 'executor',
          displayName: '测试验证工程师',
          specialty: 'qa',
          personaKey: 'executor:qa',
        },
        {
          id: 'slot-be',
          layer: 'executor',
          displayName: '后端开发者',
          specialty: 'backend',
          personaKey: 'executor:backend',
        },
        {
          id: 'slot-quality',
          layer: 'reviewer',
          displayName: '质量评审员',
          specialty: 'quality',
          personaKey: 'reviewer:quality',
        },
      ],
      layerNodes: [
        {
          parentSessionId: 'root',
          personaKey: 'executor:qa',
          roleLayer: 'tester',
          sessionId: 'qa-session',
          state: 'completed',
          displayName: '测试验证工程师',
        },
      ],
    });

    const tester = model.layers.find((card) => card.layer === 'tester');
    const executor = model.layers.find((card) => card.layer === 'executor');
    const reviewer = model.layers.find((card) => card.layer === 'reviewer');

    expect(tester?.status).toBe('done');
    expect(
      tester?.members.some(
        (member) => member.name === '测试验证工程师' && member.state === 'completed',
      ),
    ).toBe(true);
    expect(executor?.members.some((member) => member.name === '测试验证工程师')).toBe(false);
    expect(executor?.members.map((member) => member.name)).toContain('后端开发者');
    expect(reviewer?.members.map((member) => member.name)).toContain('质量评审员');
  });
});
