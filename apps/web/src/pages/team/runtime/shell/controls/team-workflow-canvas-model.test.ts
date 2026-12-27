import { describe, expect, it } from 'vitest';
import type { HandoffEntry } from '../../../../../stores/team/team-events.js';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import type { TeamDynamicEntry } from './team-dynamic-events.js';
import {
  WORKFLOW_DIAGNOSTIC_ITEM_LIMIT,
  buildTeamWorkflowCanvasModel,
  buildWorkflowDiagnostics,
  buildWorkflowNodes,
  buildWorkflowEntriesFromHandoffs,
  buildWorkflowSummary,
  classifyWorkflowError,
  collectWorkflowDismissableHandoffIds,
  computeWorkflowOverlayMaxHeight,
  resolveTeamDynamicEntryLayer,
  sumTeamDynamicEntryCounts,
  type WorkflowNodeModel,
} from './team-workflow-canvas-model.js';

function failedHandoff(overrides: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    fromRoleLayer: 'reception',
    id: 'handoff-1',
    state: 'failed',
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

const SELECTED_TEAM_FAILED: AgentTeamsSidebarTeam = {
  id: 'team-1',
  status: 'failed',
  subtitle: '',
  taskFailed: 3,
  title: '测试团队',
};

describe('team-workflow-canvas-model · 动态与失败归一', () => {
  it('错误分类沿用旧诊断简报的关键字规则', () => {
    expect(classifyWorkflowError('请求超时')).toBe('api_timeout');
    expect(classifyWorkflowError('unexpected token in module')).toBe('syntax_error');
    expect(classifyWorkflowError('tool binding not found')).toBe('tool_binding');
    expect(classifyWorkflowError('未知错误')).toBe('unknown');
  });

  it('动态层级优先取结构化 layer，缺失时按 label 别名回退', () => {
    expect(resolveTeamDynamicEntryLayer(entry({ layer: 'executor', layerLabel: null }))).toBe(
      'executor',
    );
    expect(resolveTeamDynamicEntryLayer(entry({ layer: null, layerLabel: '规划' }))).toBe('pm1');
    expect(resolveTeamDynamicEntryLayer(entry({ layer: null, layerLabel: 'PM1' }))).toBe('pm1');
    expect(resolveTeamDynamicEntryLayer(entry({ layer: null, layerLabel: '未知' }))).toBeNull();
  });

  it('诊断分组过滤 reviewDispositionHandled，并按可关闭项前置分区', () => {
    const diagnostics = buildWorkflowDiagnostics(
      [
        failedHandoff({
          id: 'executor-1',
          toRoleLayer: 'executor',
          failureReason: '未知错误',
        }),
        failedHandoff({ id: 'pm1-1', failureReason: '未知错误' }),
        failedHandoff({
          id: 'handled',
          failureReason: '已确认处置',
          reviewDispositionHandled: true,
        }),
      ],
      null,
    );

    expect(diagnostics.visibleFailedHandoffs.map((item) => item.id)).toEqual([
      'executor-1',
      'pm1-1',
    ]);
    expect(diagnostics.totalFailed).toBe(2);
    const items = diagnostics.groups[0]?.items ?? [];
    expect(items[0]?.handoffId).toBe('pm1-1');
    expect(items[1]?.handoffId).toBe('executor-1');
    expect(items[1]?.dismissable).toBe(false);
  });

  it('无 handoff 级失败但 team.taskFailed>0 时回落会话级条目', () => {
    const diagnostics = buildWorkflowDiagnostics([], SELECTED_TEAM_FAILED);

    expect(diagnostics.totalFailed).toBe(3);
    expect(diagnostics.groups).toHaveLength(1);
    expect(diagnostics.groups[0]?.items[0]?.handoffId).toBe('session-level');
    expect(diagnostics.groups[0]?.items[0]?.layerLabel).toBe('会话级');
    expect(diagnostics.groups[0]?.items[0]?.message).toContain('3 个任务执行失败');
    expect(diagnostics.failedLayerId).toBeNull();
  });

  it('可关闭 ID 只包含可见失败里允许关闭的项', () => {
    const ids = collectWorkflowDismissableHandoffIds([
      failedHandoff({ id: 'pm1-1', toRoleLayer: 'pm1' }),
      failedHandoff({ id: 'executor-1', toRoleLayer: 'executor' }),
      failedHandoff({ id: 'reviewer-orphan', toRoleLayer: 'reviewer', dismissableFailure: true }),
    ]);

    expect(ids).toEqual(['pm1-1', 'reviewer-orphan']);
  });

  it('诊断统计补齐可恢复 / 可关闭 / 涉及层级 / 最近失败时间与条目元数据', () => {
    const diagnostics = buildWorkflowDiagnostics(
      [
        failedHandoff({
          id: 'f-pm1',
          toRoleLayer: 'pm1',
          failureReason: '请求超时',
          summary: '生成规划方案',
          retryCount: 2,
          recoverableFailure: true,
          dismissableFailure: true,
          updatedAt: 3000,
        }),
        failedHandoff({
          id: 'f-exec',
          toRoleLayer: 'executor',
          failureReason: '未知错误',
          updatedAt: 1000,
        }),
      ],
      null,
    );

    expect(diagnostics.retryableCount).toBe(1);
    expect(diagnostics.dismissableCount).toBe(1);
    expect(diagnostics.failedLayerCount).toBe(2);
    expect(diagnostics.latestFailureAt).toBe(3000);
    const items = diagnostics.groups.flatMap((group) => group.items);
    const pm1Item = items.find((item) => item.handoffId === 'f-pm1');
    expect(pm1Item?.summary).toBe('生成规划方案');
    expect(pm1Item?.retryCount).toBe(2);
    expect(pm1Item?.recoverable).toBe(true);
    expect(pm1Item?.fromLayerLabel).toBe('接待层');
    expect(pm1Item?.toLayerLabel).toBe('规划层');
  });

  it('诊断条目上限沿用旧面板的 5 条', () => {
    expect(WORKFLOW_DIAGNOSTIC_ITEM_LIMIT).toBe(5);
  });

  it('浮层最大高度按画布上方可用空间收敛，并限制在 440px 内', () => {
    expect(computeWorkflowOverlayMaxHeight(600, 100)).toBe(440);
    expect(computeWorkflowOverlayMaxHeight(400, 100)).toBe(284);
    expect(computeWorkflowOverlayMaxHeight(100, 100)).toBeNull();
    expect(computeWorkflowOverlayMaxHeight(0, 0)).toBeNull();
  });

  it('实时动态为空时从 handoff 快照合成动态（失败 / 运行 / 完成，最新在前）', () => {
    const entries = buildWorkflowEntriesFromHandoffs([
      {
        ...failedHandoff({
          id: 'h-failed',
          toRoleLayer: 'pm1',
          state: 'failed',
          failureReason: '规划输出为空',
          updatedAt: 3_000,
        }),
        recoverableFailure: true,
      },
      failedHandoff({ id: 'h-running', toRoleLayer: 'pm2', state: 'running', updatedAt: 2_000 }),
      failedHandoff({
        id: 'h-done',
        toRoleLayer: 'executor',
        state: 'completed',
        updatedAt: 1_000,
      }),
    ]);

    expect(entries.map((entry) => entry.id)).toEqual([
      'workflow-handoff-h-failed',
      'workflow-handoff-h-running',
      'workflow-handoff-h-done',
    ]);
    expect(entries[0]?.tone).toBe('danger');
    expect(entries[0]?.title).toBe('交接失败');
    expect(entries[0]?.summary).toBe('规划输出为空');
    expect(entries[0]?.layer).toBe('pm1');
    expect(entries[0]?.actions).toEqual(['可重试']);
    expect(entries[1]?.tone).toBe('info');
    expect(entries[1]?.title).toBe('开始执行');
    expect(entries[2]?.tone).toBe('success');
    expect(entries[2]?.title).toBe('交接完成');
    expect(
      buildWorkflowEntriesFromHandoffs(
        [
          failedHandoff({ id: 'a', updatedAt: 1 }),
          failedHandoff({ id: 'b', updatedAt: 2 }),
          failedHandoff({ id: 'c', updatedAt: 3 }),
        ],
        2,
      ).map((entry) => entry.id),
    ).toEqual(['workflow-handoff-c', 'workflow-handoff-b']);
  });

  it('动态总数按条目合并计数累加，与时间线筛选口径一致', () => {
    expect(sumTeamDynamicEntryCounts([entry({ count: 3 }), entry({ count: 1 })])).toBe(4);
    expect(sumTeamDynamicEntryCounts([])).toBe(0);
  });
});

describe('team-workflow-canvas-model · 节点与摘要', () => {
  it('可见失败标红对应节点并记录失败数', () => {
    const diagnostics = buildWorkflowDiagnostics(
      [
        failedHandoff({ id: 'f1', toRoleLayer: 'pm1' }),
        failedHandoff({ id: 'f2', toRoleLayer: 'pm1' }),
      ],
      null,
    );
    const nodes = buildWorkflowNodes({
      entries: [],
      handoffs: [],
      layerNodes: [],
      diagnostics,
    });
    const pm1 = nodes.find((node) => node.id === 'pm1');

    expect(pm1?.status).toBe('failed');
    expect(pm1?.failureCount).toBe(2);
    expect(pm1?.statusText).toBe('阻塞 · 2 项失败');
  });

  it('handoff 活跃态推导节点运行 / 等待 / 完成', () => {
    const diagnostics = buildWorkflowDiagnostics([], null);
    const nodes = buildWorkflowNodes({
      entries: [],
      handoffs: [
        { ...failedHandoff({ id: 'h1', toRoleLayer: 'pm1', updatedAt: 2000 }), state: 'completed' },
        { ...failedHandoff({ id: 'h2', toRoleLayer: 'pm2', updatedAt: 1500 }), state: 'running' },
        {
          ...failedHandoff({ id: 'h3', toRoleLayer: 'executor', updatedAt: 1200 }),
          state: 'pending',
        },
      ],
      layerNodes: [],
      diagnostics,
    });
    const byId = Object.fromEntries(nodes.map((node) => [node.id, node.status]));

    expect(byId.pm1).toBe('done');
    expect(byId.pm2).toBe('running');
    expect(byId.executor).toBe('waiting');
    // 接待层没有入站 handoff 时看它发出的交接：completed → 接待层已完成
    expect(byId.reception).toBe('done');
    expect(byId.tester).toBe('idle');
  });

  it('同秒内 completed 与 running 并存时优先活跃项（不误显示已完成）', () => {
    const diagnostics = buildWorkflowDiagnostics([], null);
    const nodes = buildWorkflowNodes({
      entries: [],
      handoffs: [
        {
          ...failedHandoff({ id: 'h-done', toRoleLayer: 'executor', updatedAt: 2000 }),
          state: 'completed',
        },
        {
          ...failedHandoff({ id: 'h-running', toRoleLayer: 'executor', updatedAt: 2000 }),
          state: 'running',
        },
      ],
      layerNodes: [],
      diagnostics,
    });
    expect(nodes.find((node) => node.id === 'executor')?.status).toBe('running');
  });

  it('接待层发出的交接失败时仍视为已完成派发，而不是等待上游', () => {
    const diagnostics = buildWorkflowDiagnostics([], null);
    const nodes = buildWorkflowNodes({
      entries: [],
      handoffs: [failedHandoff({ id: 'h-outbound', toRoleLayer: 'pm1', state: 'failed' })],
      layerNodes: [],
      diagnostics,
    });
    const byId = Object.fromEntries(nodes.map((node) => [node.id, node.status]));

    expect(byId.reception).toBe('done');
    expect(byId.pm1).toBe('waiting');
  });

  it('等待类 info 动态（如等待你的回复）不会把节点误判为已完成', () => {
    const diagnostics = buildWorkflowDiagnostics([], null);
    const nodes = buildWorkflowNodes({
      entries: [
        entry({
          layer: 'pm1',
          layerLabel: '规划',
          tone: 'info',
          title: '等待你的回复',
          summary: 'PM1 需要你先补充仓库与部署约束',
        }),
      ],
      handoffs: [],
      layerNodes: [],
      diagnostics,
    });
    const byId = Object.fromEntries(nodes.map((node) => [node.id, node.status]));

    expect(byId.pm1).toBe('waiting');
  });

  it('layerNode 的 completed 状态可点亮节点，没有 handoff 时回落到动态 tone', () => {
    const diagnostics = buildWorkflowDiagnostics([], null);
    const nodes = buildWorkflowNodes({
      entries: [entry({ layer: 'tester', layerLabel: '测试', tone: 'success' })],
      handoffs: [],
      layerNodes: [
        {
          parentSessionId: null,
          roleLayer: 'reception',
          sessionId: 's-1',
          state: 'completed',
        },
      ],
      diagnostics,
    });
    const byId = Object.fromEntries(nodes.map((node) => [node.id, node.status]));

    expect(byId.reception).toBe('done');
    expect(byId.tester).toBe('done');
    expect(byId.pm1).toBe('idle');
  });

  it('上游阻塞后，下游空闲节点标成等待上游而不是待命', () => {
    const diagnostics = buildWorkflowDiagnostics(
      [failedHandoff({ id: 'f1', toRoleLayer: 'pm1' })],
      null,
    );
    const nodes = buildWorkflowNodes({
      entries: [],
      handoffs: [],
      layerNodes: [],
      diagnostics,
    });
    const byId = Object.fromEntries(nodes.map((node) => [node.id, node.status]));

    expect(byId.pm1).toBe('failed');
    expect(byId.pm2).toBe('waiting');
    expect(byId.executor).toBe('waiting');
    expect(byId.tester).toBe('waiting');
    expect(byId.reviewer).toBe('waiting');
  });

  it('节点详情模型聚合关联交接、会话实例与动态上限', () => {
    const diagnostics = buildWorkflowDiagnostics([], null);
    const nodes = buildWorkflowNodes({
      entries: Array.from({ length: 6 }, (_, index) =>
        entry({ id: `e-${index}`, layer: 'pm1', title: `动态 ${index}` }),
      ),
      handoffs: [
        failedHandoff({
          id: 'h-old',
          toRoleLayer: 'pm1',
          state: 'completed',
          updatedAt: 1000,
          summary: '旧交接',
        }),
        failedHandoff({
          id: 'h-new',
          fromRoleLayer: 'pm1',
          toRoleLayer: 'pm2',
          state: 'running',
          updatedAt: 2000,
          summary: '新交接',
        }),
        failedHandoff({ id: 'h-other', toRoleLayer: 'executor', updatedAt: 3000 }),
      ],
      layerNodes: [
        {
          sessionId: 's-pm1',
          parentSessionId: 's-root',
          roleLayer: 'pm1',
          state: 'running',
          displayName: '规划师 A',
          substate: 'drafting_spec',
        },
        { sessionId: 's-exec', parentSessionId: 's-root', roleLayer: 'executor', state: 'idle' },
      ],
      diagnostics,
    });
    const pm1 = nodes.find((node) => node.id === 'pm1');

    expect(pm1?.handoffs.map((handoff) => handoff.id)).toEqual(['h-new', 'h-old']);
    expect(pm1?.handoffs[0]).toMatchObject({
      direction: 'outbound',
      stateLabel: '执行中',
      fromLayerLabel: '规划层',
      toLayerLabel: '管控层',
      summary: '新交接',
    });
    expect(pm1?.handoffs[1]).toMatchObject({
      direction: 'inbound',
      stateLabel: '已完成',
      summary: '旧交接',
    });
    expect(pm1?.sessions).toHaveLength(1);
    expect(pm1?.sessions[0]).toMatchObject({
      sessionId: 's-pm1',
      label: '规划师 A',
      stateLabel: '执行中',
      substateLabel: '草拟规格',
    });
    expect(pm1?.entryCount).toBe(6);
    expect(pm1?.recentEntries).toHaveLength(5);
  });

  it('摘要按 阻塞 > 运行中 > 全部完成 > 进行中 优先级生成', () => {
    const diagnosticsWithFailure = buildWorkflowDiagnostics(
      [failedHandoff({ id: 'f1', toRoleLayer: 'pm1' })],
      null,
    );
    const failedNodes = buildWorkflowNodes({
      entries: [],
      handoffs: [],
      layerNodes: [],
      diagnostics: diagnosticsWithFailure,
    });
    expect(buildWorkflowSummary(failedNodes, diagnosticsWithFailure)).toEqual({
      liveState: 'blocked',
      text: '规划层阻塞 · 1 项失败',
    });

    const nodes: WorkflowNodeModel[] = [
      {
        id: 'reception',
        label: '接待层',
        shortLabel: '接待',
        roleLabel: '需求接待',
        description: '',
        status: 'done',
        statusText: '已完成',
        failureCount: 0,
        entryCount: 0,
        recentEntries: [],
        handoffs: [],
        sessions: [],
      },
      {
        id: 'pm1',
        label: '规划层',
        shortLabel: '规划',
        roleLabel: '任务规划',
        description: '',
        status: 'running',
        statusText: '运行中',
        failureCount: 0,
        entryCount: 0,
        recentEntries: [],
        handoffs: [],
        sessions: [],
      },
    ];
    const noFailure = buildWorkflowDiagnostics([], null);
    expect(buildWorkflowSummary(nodes, noFailure)).toEqual({
      liveState: 'running',
      text: '运行中 · 规划层',
    });
  });

  it('总模型累计动态条数并取最新一条作为 ticker', () => {
    const model = buildTeamWorkflowCanvasModel({
      entries: [
        entry({ id: 'newest', count: 2, title: '最新' }),
        entry({ id: 'older', count: 1, title: '更早' }),
      ],
      selectedTeam: null,
    });

    expect(model.dynamicCount).toBe(3);
    expect(model.latestEntry?.id).toBe('newest');
    expect(model.nodes.find((node) => node.id === 'pm1')?.status).toBe('done');
  });
});
