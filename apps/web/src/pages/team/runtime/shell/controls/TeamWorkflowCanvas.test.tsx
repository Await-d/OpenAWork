// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HandoffEntry, TeamRoleLayer } from '../../../../../stores/team/team-events.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import type { ChatMessage } from '../../../../../components/conversation-runtime/messages/support.js';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import type { TeamDynamicEntry } from './team-dynamic-events.js';
import { TeamWorkflowCanvas, type TeamWorkflowCanvasProps } from './TeamWorkflowCanvas.js';

function makeFailedHandoff(input: {
  id: string;
  toRoleLayer: TeamRoleLayer;
  dismissableFailure?: boolean;
  failureReason?: string;
  recoverableFailure?: boolean;
  retryCount?: number;
  paused?: boolean;
  reviewDispositionHandled?: boolean;
  summary?: string;
}): HandoffEntry {
  return {
    dismissableFailure: input.dismissableFailure,
    failureReason: input.failureReason ?? '未知错误',
    fromRoleLayer: 'pm2',
    id: input.id,
    paused: input.paused,
    recoverableFailure: input.recoverableFailure,
    retryCount: input.retryCount,
    reviewDispositionHandled: input.reviewDispositionHandled,
    state: 'failed',
    summary: input.summary,
    toRoleLayer: input.toRoleLayer,
    updatedAt: 1_700_000_000_000,
  };
}

function makeEntry(index: number, overrides: Partial<TeamDynamicEntry> = {}): TeamDynamicEntry {
  return {
    actions: [],
    count: 1,
    eventLabel: '会话更新',
    id: `entry-${index + 1}`,
    layer: null,
    layerLabel: '规划',
    summary: `摘要 ${index + 1}`,
    timeLabel: `10:0${index}`,
    title: `动态 ${index + 1}`,
    tone: 'info',
    ...overrides,
  };
}

const TEAM_WITH_SESSION_LEVEL_FAILURES: AgentTeamsSidebarTeam = {
  id: 'team-1',
  status: 'failed',
  subtitle: '',
  taskFailed: 3,
  title: '测试团队',
};

const PM1_FAILURE = makeFailedHandoff({
  id: 'handoff-pm1-1',
  toRoleLayer: 'pm1',
  failureReason: 'planning-generation-failed: 项目调查返回无效 JSON：{...}；需要用户介入',
});

const TESTER_FAILURE = makeFailedHandoff({
  id: 'handoff-tester-1',
  toRoleLayer: 'tester',
  failureReason: '测试阶段环境不可用，无法继续。',
});

const EXECUTOR_FAILURE = makeFailedHandoff({
  id: 'handoff-executor-1',
  toRoleLayer: 'executor',
  failureReason: '执行阶段产物缺失，无法继续。',
});

const REVIEWER_FAILURE = makeFailedHandoff({
  id: 'handoff-reviewer-1',
  toRoleLayer: 'reviewer',
  failureReason: '评审阶段未通过且不可恢复。',
});

function renderCanvas(overrides: Partial<TeamWorkflowCanvasProps> = {}) {
  return render(
    <TeamWorkflowCanvas
      entries={overrides.entries ?? []}
      handoffs={overrides.handoffs ?? []}
      failedHandoffs={overrides.failedHandoffs ?? []}
      selectedTeam={overrides.selectedTeam ?? null}
      layerNodes={overrides.layerNodes}
      onRetryFailed={overrides.onRetryFailed}
      retrying={overrides.retrying}
      onDismissFailed={overrides.onDismissFailed}
      dismissingHandoffIds={overrides.dismissingHandoffIds}
      onOpenCanvas={overrides.onOpenCanvas}
      layerMessages={overrides.layerMessages}
    />,
  );
}

function openDiagnostics(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: /错误诊断/ }));
  return screen.getByRole('dialog', { name: '错误诊断简报' });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TeamWorkflowCanvas · 节点与整体交互', () => {
  it('无动态、无失败、无活跃交接时返回 null', () => {
    const { container } = renderCanvas();
    expect(container.firstChild).toBeNull();
  });

  it('渲染六个工作流节点并展示失败节点徽标、摘要与最新动态', () => {
    renderCanvas({
      entries: [
        makeEntry(0, {
          layer: 'reception',
          layerLabel: '接待',
          title: '已执行 reply_direct',
          summary: '解析需求并派发规划层',
        }),
      ],
      failedHandoffs: [
        makeFailedHandoff({ id: 'f1', toRoleLayer: 'pm1' }),
        makeFailedHandoff({ id: 'f2', toRoleLayer: 'pm1' }),
      ],
    });

    expect(screen.getByRole('region', { name: '团队工作流画布' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /点击查看详情/ })).toHaveLength(6);
    expect(
      screen.getByRole('button', { name: '规划层，阻塞 · 2 项失败，点击查看详情' }),
    ).toBeTruthy();
    expect(screen.getByText('规划层阻塞 · 2 项失败')).toBeTruthy();
    expect(screen.getByText('规划层').className).toContain('team-wf-node__name');
    expect(screen.getByText('2', { selector: '.team-wf-node__badge' })).toBeTruthy();
    const pm1Node = screen.getByRole('button', {
      name: '规划层，阻塞 · 2 项失败，点击查看详情',
    });
    expect(within(pm1Node).getByText('失败')).toBeTruthy();
    expect(screen.getByText('已执行 reply_direct · 解析需求并派发规划层')).toBeTruthy();
    expect(document.querySelectorAll('.team-wf-edge')).toHaveLength(5);
  });

  it('点击节点打开节点详情，再点同一节点或关闭按钮可收起', () => {
    renderCanvas({
      entries: [makeEntry(0, { layer: 'pm1', layerLabel: '规划', title: '已执行 reply_direct' })],
      failedHandoffs: [PM1_FAILURE],
    });

    const nodeButton = screen.getByRole('button', {
      name: '规划层，阻塞 · 1 项失败，点击查看详情',
    });
    fireEvent.click(nodeButton);

    const inspector = screen.getByRole('dialog', { name: '规划层节点详情' });
    expect(inspector.getAttribute('role')).toBe('dialog');
    expect(within(inspector).getByText('错误诊断简报')).toBeTruthy();
    expect(within(inspector).getByText(PM1_FAILURE.failureReason ?? '')).toBeTruthy();
    expect(within(inspector).getByText('已执行 reply_direct')).toBeTruthy();
    expect(nodeButton.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(within(inspector).getByRole('button', { name: '关闭节点详情' }));
    expect(screen.queryByRole('dialog', { name: '规划层节点详情' })).toBeNull();

    fireEvent.click(nodeButton);
    expect(screen.getByRole('dialog', { name: '规划层节点详情' })).toBeTruthy();
    fireEvent.click(nodeButton);
    expect(screen.queryByRole('dialog', { name: '规划层节点详情' })).toBeNull();
  });

  it('收起后隐藏节点与 ticker，保留迷你进度与药丸，展开可恢复', () => {
    renderCanvas({
      entries: [makeEntry(0, { layer: 'pm1', layerLabel: '规划' })],
      failedHandoffs: [PM1_FAILURE],
    });

    fireEvent.click(screen.getByRole('button', { name: '收起工作流画布' }));

    expect(screen.queryByRole('button', { name: /点击查看详情/ })).toBeNull();
    expect(document.querySelectorAll('.team-wf-mini i')).toHaveLength(6);
    expect(screen.getByRole('button', { name: /错误诊断/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /团队动态/ })).toBeTruthy();
    const expandButton = screen.getByRole('button', { name: '展开工作流画布' });
    expect(expandButton.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(expandButton);
    expect(screen.getAllByRole('button', { name: /点击查看详情/ })).toHaveLength(6);
  });

  it('动态药丸打开时间线抽屉并渲染只读动作标签', () => {
    renderCanvas({
      entries: [
        makeEntry(0, {
          layer: 'pm1',
          layerLabel: '规划',
          title: '等待你的回复',
          summary: '需要你补充仓库与部署约束',
          actions: ['GitHub', 'Google'],
          tone: 'info',
        }),
        makeEntry(1, {
          layer: 'reception',
          layerLabel: '接待',
          title: '会话已创建',
          summary: 'Team b log',
        }),
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: /团队动态：/ }));
    const dialog = screen.getByRole('dialog', { name: '团队动态' });

    expect(within(dialog).getByText('等待你的回复')).toBeTruthy();
    expect(within(dialog).getByText('GitHub')).toBeTruthy();
    expect(within(dialog).getByText('Google')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'GitHub' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Google' })).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '规划 1' }));
    expect(screen.getByText('等待你的回复')).toBeTruthy();
    expect(screen.queryByText('会话已创建')).toBeNull();
  });

  it('时间线可定位到节点，节点详情也可跳回该层时间线', () => {
    renderCanvas({
      entries: [
        makeEntry(0, { layer: 'pm1', layerLabel: '规划', title: '规划动态' }),
        makeEntry(1, { layer: 'reception', layerLabel: '接待', title: '接待动态' }),
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: /团队动态：/ }));
    fireEvent.click(screen.getByRole('button', { name: '定位到规划层节点' }));

    const inspector = screen.getByRole('dialog', { name: '规划层节点详情' });
    fireEvent.click(
      within(inspector).getByRole('button', { name: '在团队动态中查看该层全部动态 →' }),
    );
    const timeline = screen.getByRole('dialog', { name: '团队动态' });
    expect(within(timeline).getByText('规划动态')).toBeTruthy();
    expect(within(timeline).queryByText('接待动态')).toBeNull();
  });

  it('Esc 与点击画布外区域都会关闭浮层', () => {
    renderCanvas({ entries: [makeEntry(0, { layer: 'reception', layerLabel: '接待' })] });

    fireEvent.click(screen.getByRole('button', { name: /团队动态：/ }));
    expect(screen.getByRole('dialog', { name: '团队动态' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '团队动态' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /团队动态：/ }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog', { name: '团队动态' })).toBeNull();
  });

  it('动态计数在药丸 / 标题 / 筛选 chip 间保持一致（含合并 ×count）', () => {
    renderCanvas({
      entries: [
        makeEntry(0, { layer: 'pm1', layerLabel: '规划', count: 3 }),
        makeEntry(1, { layer: 'reception', layerLabel: '接待', count: 1 }),
      ],
    });

    expect(screen.getByRole('button', { name: '团队动态：4 条动态' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '团队动态：4 条动态' }));
    const dialog = screen.getByRole('dialog', { name: '团队动态' });

    expect(within(dialog).getByRole('heading', { name: /团队动态\s*4/ })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '全部 4' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '规划 3' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '接待 1' })).toBeTruthy();
  });

  it('筛选层级滚出动态窗口后自动回退到全部，不出现空列表', () => {
    const { rerender } = renderCanvas({
      entries: [
        makeEntry(0, { layer: 'pm1', layerLabel: '规划', title: '规划动态' }),
        makeEntry(1, { layer: 'reception', layerLabel: '接待', title: '接待动态' }),
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: /团队动态：/ }));
    fireEvent.click(screen.getByRole('button', { name: '规划 1' }));
    expect(screen.queryByText('接待动态')).toBeNull();

    rerender(
      <TeamWorkflowCanvas
        entries={[makeEntry(1, { layer: 'reception', layerLabel: '接待', title: '接待动态' })]}
        handoffs={[]}
        failedHandoffs={[]}
        selectedTeam={null}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: '团队动态' });
    expect(within(dialog).getByText('接待动态')).toBeTruthy();
    expect(
      within(dialog).getByRole('button', { name: '全部 1' }).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('打开浮层时焦点进入关闭按钮，Esc 关闭后回到触发按钮', () => {
    renderCanvas({
      entries: [makeEntry(0, { layer: 'reception', layerLabel: '接待' })],
    });
    const trigger = screen.getByRole('button', { name: /团队动态：/ });
    trigger.focus();
    fireEvent.click(trigger);

    const closeButton = screen.getByRole('button', { name: '关闭团队动态' });
    expect(document.activeElement).toBe(closeButton);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
  });

  it('未传失败诊断输入时（classic 模式）画布不展示失败药丸，节点只按 handoff 状态呈现', () => {
    renderCanvas({
      entries: [makeEntry(0, { layer: 'reception', layerLabel: '接待' })],
      handoffs: [
        {
          ...makeFailedHandoff({ id: 'h-1', toRoleLayer: 'pm1' }),
          fromRoleLayer: 'reception',
        },
      ],
      failedHandoffs: [],
    });

    expect(screen.queryByRole('button', { name: /错误诊断/ })).toBeNull();
    expect(screen.getByRole('button', { name: '规划层，等待上游，点击查看详情' })).toBeTruthy();
    expect(screen.queryByText('规划层阻塞')).toBeNull();
  });
});

describe('TeamWorkflowCanvas · 打开画布入口', () => {
  it('传入 onOpenCanvas 时头部渲染「打开画布」按钮并触发回调', () => {
    const onOpenCanvas = vi.fn();
    renderCanvas({ entries: [makeEntry(0)], onOpenCanvas });
    fireEvent.click(screen.getByRole('button', { name: '打开画布' }));
    expect(onOpenCanvas).toHaveBeenCalledTimes(1);
  });

  it('未传入 onOpenCanvas 时不渲染入口', () => {
    renderCanvas({ entries: [makeEntry(0)] });
    expect(screen.queryByRole('button', { name: '打开画布' })).toBeNull();
  });
});

describe('TeamWorkflowCanvas · 错误诊断（迁移自 ErrorDiagnosticsPanel）', () => {
  it('仅对可 dismiss 的 handoff 渲染「关闭」按钮（executor / reviewer 不渲染）', () => {
    renderCanvas({
      failedHandoffs: [PM1_FAILURE, TESTER_FAILURE, EXECUTOR_FAILURE, REVIEWER_FAILURE],
      onDismissFailed: () => undefined,
    });
    const dialog = openDiagnostics();

    expect(within(dialog).getByRole('button', { name: '关闭失败项 handoff-pm1-1' })).toBeTruthy();
    expect(
      within(dialog).getByRole('button', { name: '关闭失败项 handoff-tester-1' }),
    ).toBeTruthy();
    expect(
      within(dialog).queryByRole('button', { name: '关闭失败项 handoff-executor-1' }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole('button', { name: '关闭失败项 handoff-reviewer-1' }),
    ).toBeNull();
  });

  it('点击「关闭」调用 onDismissFailed 且不关闭浮层', () => {
    const onDismissFailed = vi.fn();
    renderCanvas({ failedHandoffs: [PM1_FAILURE], onDismissFailed });
    const dialog = openDiagnostics();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭失败项 handoff-pm1-1' }));

    expect(onDismissFailed).toHaveBeenCalledTimes(1);
    expect(onDismissFailed).toHaveBeenCalledWith(['handoff-pm1-1']);
    expect(screen.getByRole('dialog', { name: '错误诊断简报' })).toBeTruthy();
    expect(screen.getByText(PM1_FAILURE.failureReason ?? '')).toBeTruthy();
  });

  it('dismissingHandoffIds 命中时按钮禁用并显示「关闭中…」', () => {
    renderCanvas({
      failedHandoffs: [PM1_FAILURE],
      onDismissFailed: () => undefined,
      dismissingHandoffIds: ['handoff-pm1-1'],
    });
    const dialog = openDiagnostics();
    const dismissButton = within(dialog).getByRole('button', {
      name: '关闭失败项 handoff-pm1-1',
    });

    expect(dismissButton.hasAttribute('disabled')).toBe(true);
    expect(dismissButton.textContent).toBe('关闭中…');
  });

  it('服务端标记 recoverableFailure 的失败不渲染「关闭」按钮', () => {
    const recoverableFailure = makeFailedHandoff({
      id: 'handoff-pm1-recoverable',
      toRoleLayer: 'pm1',
      failureReason: '网络抖动，等待自动重试。',
      recoverableFailure: true,
    });
    renderCanvas({ failedHandoffs: [recoverableFailure], onDismissFailed: () => undefined });
    const dialog = openDiagnostics();

    expect(
      within(dialog).queryByRole('button', { name: '关闭失败项 handoff-pm1-recoverable' }),
    ).toBeNull();
  });

  it('超过 5 项时只渲染 5 个逐项按钮，并提供「关闭其余 N 项」批量入口', () => {
    const onDismissFailed = vi.fn();
    const sevenDismissable = Array.from({ length: 7 }, (_, index) =>
      makeFailedHandoff({
        id: `handoff-pm1-${index + 1}`,
        toRoleLayer: 'pm1',
        failureReason: '未知错误',
      }),
    );
    renderCanvas({ failedHandoffs: sevenDismissable, onDismissFailed });
    const dialog = openDiagnostics();

    const itemButtons = within(dialog).getAllByRole('button', { name: /^关闭失败项 / });
    expect(itemButtons).toHaveLength(5);
    expect(within(dialog).queryByRole('button', { name: '关闭失败项 handoff-pm1-6' })).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭其余 2 项失败项' }));

    expect(onDismissFailed).toHaveBeenCalledTimes(1);
    expect(onDismissFailed).toHaveBeenCalledWith(['handoff-pm1-6', 'handoff-pm1-7']);
  });

  it('被截断的条目全不可关闭时不渲染批量入口，且可关闭项不会被截断吞掉', () => {
    const executorFailures = Array.from({ length: 6 }, (_, index) =>
      makeFailedHandoff({
        id: `handoff-executor-${index + 1}`,
        toRoleLayer: 'executor',
      }),
    );
    renderCanvas({
      failedHandoffs: [...executorFailures, PM1_FAILURE],
      onDismissFailed: () => undefined,
    });
    const dialog = openDiagnostics();

    expect(within(dialog).getByRole('button', { name: '关闭失败项 handoff-pm1-1' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /^关闭其余/ })).toBeNull();
  });

  it('关闭全部只提交可关闭失败项', () => {
    const onDismissFailed = vi.fn();
    renderCanvas({
      failedHandoffs: [PM1_FAILURE, TESTER_FAILURE, EXECUTOR_FAILURE],
      onDismissFailed,
    });
    const dialog = openDiagnostics();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭全部可关闭失败项' }));

    expect(onDismissFailed).toHaveBeenCalledWith(['handoff-pm1-1', 'handoff-tester-1']);
  });

  it('仅剩 reviewDispositionHandled 的失败项时画布不渲染', () => {
    const handled = makeFailedHandoff({
      id: 'handoff-pm2-handled',
      toRoleLayer: 'pm2',
      failureReason: 'PM2 处置已确认的失败',
      reviewDispositionHandled: true,
    });
    const { container } = renderCanvas({ failedHandoffs: [handled] });

    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('region', { name: '团队工作流画布' })).toBeNull();
  });

  it('reviewDispositionHandled 的失败项不渲染，其余未处置失败仍展示并计数', () => {
    const handled = makeFailedHandoff({
      id: 'handoff-pm2-handled',
      toRoleLayer: 'pm2',
      failureReason: 'PM2 处置已确认的失败',
      reviewDispositionHandled: true,
    });
    renderCanvas({
      failedHandoffs: [handled, PM1_FAILURE],
      onDismissFailed: () => undefined,
    });

    const pill = screen.getByRole('button', { name: /错误诊断：1 个任务失败/ });
    fireEvent.click(pill);
    expect(screen.queryByText('PM2 处置已确认的失败')).toBeNull();
    expect(screen.getByText(PM1_FAILURE.failureReason ?? '')).toBeTruthy();
  });

  it('服务端 dismissableFailure=false 时不渲染「关闭」按钮', () => {
    const blocked = makeFailedHandoff({
      id: 'handoff-pm1-blocked',
      toRoleLayer: 'pm1',
      dismissableFailure: false,
    });
    renderCanvas({ failedHandoffs: [blocked], onDismissFailed: () => undefined });
    const dialog = openDiagnostics();

    expect(
      within(dialog).queryByRole('button', { name: '关闭失败项 handoff-pm1-blocked' }),
    ).toBeNull();
  });

  it('服务端 dismissableFailure=true 时 executor 失败也渲染「关闭」按钮（orphaned）', () => {
    const orphaned = makeFailedHandoff({
      id: 'handoff-executor-orphaned',
      toRoleLayer: 'executor',
      dismissableFailure: true,
    });
    renderCanvas({ failedHandoffs: [orphaned], onDismissFailed: () => undefined });
    const dialog = openDiagnostics();

    expect(
      within(dialog).getByRole('button', { name: '关闭失败项 handoff-executor-orphaned' }),
    ).toBeTruthy();
  });

  it('无 handoff 级失败但 selectedTeam.taskFailed>0 时仍渲染会话级回退项', () => {
    renderCanvas({
      selectedTeam: TEAM_WITH_SESSION_LEVEL_FAILURES,
      onDismissFailed: () => undefined,
    });
    const dialog = openDiagnostics();

    expect(within(dialog).getByText(/3 个任务执行失败/)).toBeTruthy();
    expect(within(dialog).getByText(/会话级/)).toBeTruthy();
  });

  it('没有可恢复失败项时不渲染「一键重试」按钮', () => {
    renderCanvas({ failedHandoffs: [PM1_FAILURE], onRetryFailed: () => undefined });
    const dialog = openDiagnostics();

    expect(within(dialog).queryByRole('button', { name: '一键重试失败任务' })).toBeNull();
  });

  it('存在可恢复失败项时渲染「一键重试」按钮并触发回调，重试中禁用', () => {
    const onRetryFailed = vi.fn();
    const recoverableFailure = makeFailedHandoff({
      id: 'handoff-pm1-recoverable',
      toRoleLayer: 'pm1',
      failureReason: '网络抖动，等待自动重试。',
      recoverableFailure: true,
    });
    const { rerender } = renderCanvas({
      failedHandoffs: [recoverableFailure],
      onRetryFailed,
    });
    let dialog = openDiagnostics();

    const retryButton = within(dialog).getByRole('button', { name: '一键重试失败任务' });
    fireEvent.click(retryButton);
    expect(onRetryFailed).toHaveBeenCalledTimes(1);

    rerender(
      <TeamWorkflowCanvas
        entries={[]}
        handoffs={[]}
        failedHandoffs={[recoverableFailure]}
        selectedTeam={null}
        onRetryFailed={onRetryFailed}
        retrying
      />,
    );
    dialog = screen.getByRole('dialog', { name: '错误诊断简报' });
    const disabledButton = within(dialog).getByRole('button', { name: '一键重试失败任务' });
    expect(disabledButton.hasAttribute('disabled')).toBe(true);
    expect(disabledButton.textContent).toBe('重试中…');
  });
});

describe('TeamWorkflowCanvas · 浮层面板信息密度', () => {
  it('节点详情展示各层真实对话消息、交接、成员与动态', () => {
    renderCanvas({
      entries: [
        makeEntry(0, {
          layer: 'pm1',
          layerLabel: '规划',
          title: '等待你的回复',
          summary: '需要你补充仓库与部署约束',
          detail: '仓库地址是什么？',
          actions: ['回答澄清问题'],
        }),
      ],
      handoffs: [
        {
          ...makeFailedHandoff({ id: 'h-pm1', toRoleLayer: 'pm1', failureReason: '规划输出为空' }),
          state: 'running',
          fromRoleLayer: 'reception',
          summary: '生成实施计划',
          retryCount: 2,
          startedAt: 1_700_000_000_000,
        },
      ],
      layerNodes: [
        {
          sessionId: 'session-pm1-1',
          parentSessionId: 'root',
          roleLayer: 'pm1',
          state: 'running',
          displayName: '规划师 A',
          substate: 'drafting_spec',
        },
      ],
      failedHandoffs: [],
      layerMessages: [
        {
          layer: 'pm1',
          messages: [
            {
              id: 'msg-pm1',
              role: 'assistant',
              content: '这是规划层的真实对话内容。',
              parts: [],
              createdAt: 1_700_000_000_000,
            } satisfies ChatMessage,
          ],
          sessionIds: ['session-pm1-1'],
          isActive: false,
          displayName: '规划师 A',
        },
      ],
    });

    const nodeButton = screen.getByRole('button', { name: '规划层，运行中，点击查看详情' });
    expect(within(nodeButton).getByText('1/1')).toBeTruthy();
    fireEvent.click(nodeButton);
    const inspector = screen.getByRole('dialog', { name: '规划层节点详情' });

    expect(within(inspector).getByText('动态记录')).toBeTruthy();
    expect(within(inspector).getByText('活跃成员')).toBeTruthy();
    expect(within(inspector).getByText('1 / 1')).toBeTruthy();
    expect(within(inspector).getByText('生成实施计划')).toBeTruthy();
    expect(within(inspector).getByText('接待层 → 规划层')).toBeTruthy();
    expect(within(inspector).getByText('重试 ×2')).toBeTruthy();
    expect(within(inspector).getAllByText('规划师 A')).toHaveLength(2);
    expect(within(inspector).getByText('这是规划层的真实对话内容。')).toBeTruthy();
    expect(within(inspector).getByText('草拟规格')).toBeTruthy();
    expect(within(inspector).getByText('仓库地址是什么？')).toBeTruthy();
    expect(within(inspector).getByText('回答澄清问题')).toBeTruthy();
  });

  it('错误诊断展示统计与失败元数据，并可展开被截断的其余失败项', () => {
    const failures = Array.from({ length: 7 }, (_, index) =>
      makeFailedHandoff({
        id: `handoff-pm1-${index + 1}`,
        toRoleLayer: 'pm1',
        failureReason: `失败原因 ${index + 1}`,
        dismissableFailure: true,
        retryCount: index === 0 ? 2 : undefined,
        recoverableFailure: index === 0 ? true : undefined,
      }),
    );
    renderCanvas({ failedHandoffs: failures, onDismissFailed: () => undefined });
    const dialog = openDiagnostics();

    expect(within(dialog).getByText('涉及层级')).toBeTruthy();
    expect(within(dialog).getByText('可恢复 1')).toBeTruthy();
    expect(within(dialog).getByText('重试 ×2')).toBeTruthy();
    expect(within(dialog).getAllByText('可恢复').length).toBeGreaterThanOrEqual(2);
    expect(within(dialog).getByText('失败原因 1')).toBeTruthy();
    expect(within(dialog).queryByText('失败原因 6')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '展开其余 2 项失败项' }));
    expect(within(dialog).getByText('失败原因 6')).toBeTruthy();
    expect(within(dialog).getByText('失败原因 7')).toBeTruthy();
  });

  it('团队动态面板展示统计、搜索与条目详情 / 建议动作', () => {
    renderCanvas({
      entries: [
        makeEntry(0, {
          layer: 'pm1',
          layerLabel: '规划',
          title: '等待你的回复',
          summary: '需要你补充仓库与部署约束',
          detail: '仓库地址是什么？',
          actions: ['回答澄清问题'],
        }),
        makeEntry(1, {
          layer: 'reception',
          layerLabel: '接待',
          title: '会话已创建',
          summary: 'Team b log',
        }),
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: /团队动态：/ }));
    const dialog = screen.getByRole('dialog', { name: '团队动态' });

    expect(within(dialog).getByText('动态条数')).toBeTruthy();
    expect(within(dialog).getByText('分组记录')).toBeTruthy();
    expect(within(dialog).getByText('仓库地址是什么？')).toBeTruthy();
    expect(within(dialog).getByText('建议动作')).toBeTruthy();

    const search = within(dialog).getByRole('searchbox', { name: '搜索团队动态' });
    fireEvent.change(search, { target: { value: '仓库' } });
    expect(within(dialog).getByText('等待你的回复')).toBeTruthy();
    expect(within(dialog).queryByText('会话已创建')).toBeNull();
  });
});
