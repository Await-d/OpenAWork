// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../../../components/conversation-runtime/messages/support.js';
import type { HandoffEntry, LayerNode } from '../../../../../stores/team/team-events.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import type { AgentTeamsTaskLane } from '../../data/team-runtime-types.js';
import type { TeamDynamicEntry } from './team-dynamic-events.js';
import { getWorkflowLayer } from './team-workflow-canvas-model.js';
import { buildTeamWorkflowBoardModel } from './team-workflow-board-model.js';
import { TeamWorkflowBoard } from './TeamWorkflowBoard.js';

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

function taskLane(
  id: AgentTeamsTaskLane['id'],
  cards: { id: string; title: string; assignee: string }[],
): AgentTeamsTaskLane {
  return {
    id,
    title: id,
    cards: cards.map((card) => ({
      assignee: card.assignee,
      assigneeAccent: 'var(--accent)',
      description: '',
      id: card.id,
      priority: 'medium',
      tags: [],
      title: card.title,
    })),
  };
}

function emptyModel() {
  return buildTeamWorkflowBoardModel({ entries: [], selectedTeam: null });
}

beforeEach(() => {
  window.localStorage.removeItem('teamV2.workflowCanvas.feedHeight');
  window.localStorage.removeItem('teamV2.workflowCanvas.layout');
  window.localStorage.removeItem('teamV2.workflowCanvas.view');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TeamWorkflowBoard · 整体渲染', () => {
  it('渲染六层卡片、全局团队动态面板、小地图与返回对话入口', () => {
    const onBack = vi.fn();
    const model = buildTeamWorkflowBoardModel({
      entries: [
        entry({ id: 'e1', title: '规划更新' }),
        entry({ id: 'e2', layer: 'tester', layerLabel: '测试', title: '测试更新' }),
      ],
      selectedTeam: null,
    });
    render(<TeamWorkflowBoard model={model} onBackToConversation={onBack} />);

    expect(screen.getByTestId('team-workflow-board')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /点击查看详情，可拖动$/ })).toHaveLength(6);
    expect(screen.getByRole('heading', { name: '团队动态' })).toBeTruthy();
    expect(screen.getByRole('group', { name: '按层级筛选动态' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '全部动态，共 2 条' })).toBeTruthy();
    expect(screen.getByLabelText('画布地图')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^定位到/ })).toHaveLength(7);

    const list = screen.getByLabelText('团队动态列表');
    expect(within(list).getAllByRole('button')).toHaveLength(2);
    expect(within(list).getByRole('button', { name: /规划更新/ })).toBeTruthy();
    expect(within(list).getByRole('button', { name: /测试更新/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '← 返回对话' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe('TeamWorkflowBoard · 层级卡片与详情浮层', () => {
  it('卡片展示层级消息与诊断，点击打开详情并支持重试/关闭失败项', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      failedHandoffs: [
        handoff({
          dismissableFailure: true,
          failureReason: '规划阶段失败',
          id: 'fail-pm1',
          recoverableFailure: true,
          state: 'failed',
          toRoleLayer: 'pm1',
        }),
      ],
      layerMessages: [
        layerMessages({
          displayName: '规划师',
          messages: [
            chatMessage({ content: '原始需求：做画布', id: 'm1', role: 'user' }),
            chatMessage({ content: '拆成 3 个任务', id: 'm2' }),
          ],
        }),
      ],
      selectedTeam: null,
    });
    const { container } = render(
      <TeamWorkflowBoard model={model} onRetryFailed={onRetry} onDismissFailed={onDismiss} />,
    );
    const card = container.querySelector('[data-layer="pm1"]') as HTMLElement;

    expect(card.getAttribute('aria-label')).toContain('阻塞 · 1 项失败');
    expect(card.getAttribute('aria-label')).toContain('2 条消息');
    expect(within(card).getByText('拆成 3 个任务')).toBeTruthy();
    // 有失败诊断时卡片只保留最新 1 条消息，避免被诊断区挤到裁切
    expect(within(card).queryByText('原始需求：做画布')).toBeNull();
    expect(within(card).getByText('还有 1 条消息 · 点击查看')).toBeTruthy();

    fireEvent.click(card);
    const dialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('pm1').label}节点详情`,
    });
    expect(within(dialog).getByText('原始需求：做画布')).toBeTruthy();
    expect(within(dialog).getByText('拆成 3 个任务')).toBeTruthy();
    expect(within(dialog).getByText('规划阶段失败')).toBeTruthy();
    expect(within(dialog).getByText('错误诊断简报')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: /一键重试失败任务/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭失败项 fail-pm1' }));
    expect(onDismiss).toHaveBeenCalledWith(['fail-pm1']);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭节点详情' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('卡片上的重试与关闭全部按钮直接触发回调，重试中禁用', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      failedHandoffs: [
        handoff({
          dismissableFailure: true,
          failureReason: '测试环境不可用',
          id: 'fail-tester',
          recoverableFailure: true,
          state: 'failed',
          toRoleLayer: 'tester',
        }),
      ],
      selectedTeam: null,
    });
    const { container, rerender } = render(
      <TeamWorkflowBoard model={model} onRetryFailed={onRetry} onDismissFailed={onDismiss} />,
    );
    const card = container.querySelector('[data-layer="tester"]') as HTMLElement;

    fireEvent.click(within(card).getByRole('button', { name: '↻ 重试' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(within(card).getByRole('button', { name: '关闭全部' }));
    expect(onDismiss).toHaveBeenCalledWith(['fail-tester']);

    rerender(
      <TeamWorkflowBoard
        model={model}
        onRetryFailed={onRetry}
        onDismissFailed={onDismiss}
        retrying
        dismissingHandoffIds={['fail-tester']}
      />,
    );
    const retryButton = within(card).getByRole('button', { name: '重试中…' });
    expect(retryButton).toHaveProperty('disabled', true);
    const dismissButton = within(card).getByRole('button', { name: '关闭全部' });
    expect(dismissButton).toHaveProperty('disabled', true);
  });
});

describe('TeamWorkflowBoard · 动态筛选与定位', () => {
  it('按层级筛选动态，点击动态定位并高亮对应卡片', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [
        entry({ id: 'e1', title: '规划更新' }),
        entry({ id: 'e2', layer: 'tester', layerLabel: '测试', title: '测试更新' }),
      ],
      selectedTeam: null,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const list = screen.getByLabelText('团队动态列表');

    const testerFilter = screen.getByRole('button', {
      name: `${getWorkflowLayer('tester').label}，1 条动态`,
    });
    fireEvent.click(testerFilter);
    expect(testerFilter.getAttribute('aria-pressed')).toBe('true');
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    expect(within(list).getByRole('button', { name: /测试更新/ })).toBeTruthy();

    fireEvent.click(within(list).getByRole('button', { name: /测试更新/ }));
    const testerCard = container.querySelector('[data-layer="tester"]');
    expect(testerCard?.getAttribute('aria-pressed')).toBe('true');
    expect(testerCard?.className).toContain('is-ping');
    expect(
      screen.getByRole('dialog', { name: `${getWorkflowLayer('tester').label}节点详情` }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '全部动态，共 2 条' }));
    expect(within(list).getAllByRole('button')).toHaveLength(2);
  });

  it('点击小地图区块定位层级并打开详情', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    fireEvent.click(
      screen.getByRole('button', { name: `定位到${getWorkflowLayer('reviewer').label}` }),
    );
    const card = container.querySelector('[data-layer="reviewer"]');
    expect(card?.getAttribute('aria-pressed')).toBe('true');
    expect(card?.className).toContain('is-ping');
    expect(
      screen.getByRole('dialog', { name: `${getWorkflowLayer('reviewer').label}节点详情` }),
    ).toBeTruthy();
  });
});

describe('TeamWorkflowBoard · 团队动态高度与全部查看', () => {
  it('团队动态面板高度可拖拽 / 键盘调整并持久化，双击复位', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [entry({ id: 'e1' }), entry({ id: 'e2', layer: 'tester', layerLabel: '测试' })],
      selectedTeam: null,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const panel = container.querySelector('[data-card-id="feed"]') as HTMLElement;
    const resizer = screen.getByRole('separator', { name: '调整团队动态面板高度' });
    const world = container.querySelector('.team-wfb-world') as HTMLElement;
    expect(panel.style.height).toBe('232px');
    expect(world.style.height).toBe('764px');

    fireEvent.pointerDown(resizer, { button: 0, clientY: 200 });
    fireEvent.pointerMove(window, { clientY: 300 });
    fireEvent.pointerUp(window, { clientY: 300 });
    expect(panel.style.height).toBe('332px');
    expect(world.style.height).toBe('864px');
    expect(resizer.getAttribute('aria-valuenow')).toBe('332');
    expect(window.localStorage.getItem('teamV2.workflowCanvas.feedHeight')).toBe('332');

    fireEvent.keyDown(resizer, { key: 'ArrowDown' });
    expect(panel.style.height).toBe('356px');
    fireEvent.keyDown(resizer, { key: 'ArrowUp' });
    expect(panel.style.height).toBe('332px');
    fireEvent.doubleClick(resizer);
    expect(panel.style.height).toBe('232px');
  });

  it('旧默认高度 196 视为未自定义并交给自动铺满，自定义高度保持原样', () => {
    window.localStorage.setItem('teamV2.workflowCanvas.feedHeight', '196');
    const legacy = render(<TeamWorkflowBoard model={emptyModel()} />);
    const legacyPanel = legacy.container.querySelector('[data-card-id="feed"]') as HTMLElement;
    expect(legacyPanel.style.height).toBe('232px');
    expect(window.localStorage.getItem('teamV2.workflowCanvas.feedHeight')).toBeNull();
    legacy.unmount();

    window.localStorage.setItem('teamV2.workflowCanvas.feedHeight', '300');
    const custom = render(<TeamWorkflowBoard model={emptyModel()} />);
    const customPanel = custom.container.querySelector('[data-card-id="feed"]') as HTMLElement;
    expect(customPanel.style.height).toBe('300px');
  });

  it('未自定义高度时按舞台高度自动铺满动态面板（整行对齐），拖拽后转为自定义', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: Array.from({ length: 10 }, (_, index) =>
        entry({ id: `auto-${index}`, title: `动态 ${index + 1}` }),
      ),
      selectedTeam: null,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1708 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 1147 });
    stage.getBoundingClientRect = () =>
      ({
        bottom: 1147,
        height: 1147,
        left: 0,
        right: 1708,
        top: 0,
        width: 1708,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    fireEvent(window, new Event('resize'));

    const panel = container.querySelector('[data-card-id="feed"]') as HTMLElement;
    const world = container.querySelector('.team-wfb-world') as HTMLElement;
    expect(panel.style.height).toBe('384px');
    expect(world.style.height).toBe('916px');
    expect(screen.getByText('113%')).toBeTruthy();
    expect(window.localStorage.getItem('teamV2.workflowCanvas.feedHeight')).toBeNull();

    const resizer = screen.getByRole('separator', { name: '调整团队动态面板高度' });
    fireEvent.pointerDown(resizer, { button: 0, clientY: 200 });
    fireEvent.pointerMove(window, { clientY: 245 });
    fireEvent.pointerUp(window, { clientY: 245 });
    expect(panel.style.height).toBe('424px');
    expect(world.style.height).toBe('956px');
    expect(window.localStorage.getItem('teamV2.workflowCanvas.feedHeight')).toBe('424');

    fireEvent.doubleClick(resizer);
    expect(panel.style.height).toBe('384px');
    expect(window.localStorage.getItem('teamV2.workflowCanvas.feedHeight')).toBeNull();
  });

  it('动态条数较少时自动高度不超过所需行数，不撑出成片空行', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: Array.from({ length: 5 }, (_, index) =>
        entry({ id: `few-${index}`, title: `动态 ${index + 1}` }),
      ),
      selectedTeam: null,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1708 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 1147 });
    fireEvent(window, new Event('resize'));

    const panel = container.querySelector('[data-card-id="feed"]') as HTMLElement;
    // 5 条动态 = 3 行（2 列网格）
    expect(panel.style.height).toBe('308px');
  });

  it('矮屏下优先保证实时团队动态可见：允许略缩缩放至少露出 3 行动态', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: Array.from({ length: 10 }, (_, index) =>
        entry({ id: `short-${index}`, title: `动态 ${index + 1}` }),
      ),
      selectedTeam: null,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1708 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 953 });
    fireEvent(window, new Event('resize'));

    const panel = container.querySelector('[data-card-id="feed"]') as HTMLElement;
    const world = container.querySelector('.team-wfb-world') as HTMLElement;
    expect(panel.style.height).toBe('308px');
    expect(world.style.height).toBe('840px');
    expect(screen.getByText('100%')).toBeTruthy();
  });

  it('HUD 实时动态条展示最新动态，点击可定位到对应层级', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [
        entry({
          id: 'e1',
          layer: 'pm1',
          layerLabel: '规划',
          title: '最新动态标题',
          summary: '实时摘要',
          timeLabel: '14:09',
        }),
      ],
      selectedTeam: null,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const ticker = screen.getByRole('button', { name: /实时动态：14:09/ });

    expect(ticker.textContent).toContain('最新动态标题');
    expect(ticker.textContent).toContain('实时摘要');

    fireEvent.click(ticker);
    expect(container.querySelector('[data-layer="pm1"]')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(
      screen.getByRole('dialog', { name: `${getWorkflowLayer('pm1').label}节点详情` }),
    ).toBeTruthy();
  });

  it('小地图比例随世界高度同步，动态面板拉高后仍与世界一致', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const map = container.querySelector('.team-wfb-minimap__map') as HTMLElement;
    expect(map.style.getPropertyValue('aspect-ratio')).toBe('1380 / 764');

    const resizer = screen.getByRole('separator', { name: '调整团队动态面板高度' });
    fireEvent.keyDown(resizer, { key: 'ArrowDown' });
    expect(map.style.getPropertyValue('aspect-ratio')).toBe('1380 / 788');
  });

  it('旧默认布局中的动态面板位置自动下移，避免与层级成员架重叠', () => {
    window.localStorage.setItem(
      'teamV2.workflowCanvas.layout',
      JSON.stringify({ reception: { x: 40, y: 0 }, feed: { x: 40, y: 418 } }),
    );
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const feed = container.querySelector('[data-card-id="feed"]') as HTMLElement;
    expect(feed.style.top).toBe('526px');
  });

  it('「查看全部」浮层展示完整动态，支持筛选、点击定位与关闭', () => {
    const longSummary =
      '这是一条非常长的团队动态摘要，包含完整的错误信息与后续处理建议，用于验证面板高度受限时仍能完整查看。';
    const model = buildTeamWorkflowBoardModel({
      entries: [
        entry({ id: 'e1', layer: 'pm1', title: '规划更新', summary: longSummary }),
        entry({
          id: 'e2',
          layer: 'tester',
          layerLabel: '测试',
          title: '测试更新',
          summary: '测试摘要',
        }),
        entry({
          id: 'e3',
          layer: null,
          layerLabel: '团队',
          title: '全局事件',
          summary: '全局摘要',
        }),
      ],
      selectedTeam: null,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);

    fireEvent.click(screen.getByRole('button', { name: '查看全部团队动态' }));
    const dialog = screen.getByRole('dialog', { name: '全部团队动态' });
    expect(within(dialog).getByText(longSummary)).toBeTruthy();
    expect(within(dialog).getByText('测试更新')).toBeTruthy();
    expect(within(dialog).getByText('全局事件')).toBeTruthy();
    expect(within(dialog).getByText('共 3 条 · 当前显示 3 条')).toBeTruthy();

    fireEvent.click(
      within(dialog).getByRole('button', { name: `${getWorkflowLayer('tester').label}，1 条动态` }),
    );
    expect(within(dialog).getByText('测试更新')).toBeTruthy();
    expect(within(dialog).queryByText('规划更新')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: /测试更新/ }));
    expect(screen.queryByRole('dialog', { name: '全部团队动态' })).toBeNull();
    expect(container.querySelector('[data-layer="tester"]')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('全部团队动态浮层支持关键词搜索与清空', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [
        entry({ id: 'e1', layer: 'pm1', title: '规划更新', summary: '拆分出三个任务' }),
        entry({
          id: 'e2',
          layer: 'tester',
          layerLabel: '测试',
          title: '测试失败',
          summary: '回归用例未通过',
        }),
      ],
      selectedTeam: null,
    });
    render(<TeamWorkflowBoard model={model} />);
    fireEvent.click(screen.getByRole('button', { name: '查看全部团队动态' }));
    const dialog = screen.getByRole('dialog', { name: '全部团队动态' });
    const search = within(dialog).getByRole('searchbox', { name: '搜索团队动态' });

    fireEvent.change(search, { target: { value: '回归' } });
    expect(within(dialog).getByText('测试失败')).toBeTruthy();
    expect(within(dialog).queryByText('规划更新')).toBeNull();
    expect(within(dialog).getByText('共 2 条 · 当前显示 1 条')).toBeTruthy();

    fireEvent.change(search, { target: { value: '不存在的关键词' } });
    expect(within(dialog).getByText('没有匹配的团队动态')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '清空' }));
    expect(within(dialog).getByText('规划更新')).toBeTruthy();
    expect(within(dialog).getByText('测试失败')).toBeTruthy();
  });

  it('节点详情浮层展示该层级的执行明细', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      handoffs: [
        handoff({
          id: 'h-detail',
          state: 'completed',
          summary: '规划任务拆分完成',
          toRoleLayer: 'pm1',
        }),
      ],
      selectedTeam: null,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    fireEvent.click(container.querySelector('[data-layer="pm1"]') as HTMLElement);
    const dialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('pm1').label}节点详情`,
    });
    expect(within(dialog).getByText('执行明细')).toBeTruthy();
    expect(within(dialog).getByText('规划任务拆分完成')).toBeTruthy();
  });

  it('卡片执行明细最多展示 4 行并提示剩余项，详情浮层展示全部', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      taskLanes: [
        taskLane(
          'doing',
          Array.from({ length: 6 }, (_, index) => ({
            id: `task-${index + 1}`,
            title: `执行任务 ${index + 1}`,
            assignee: '执行者',
          })),
        ),
      ],
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const card = container.querySelector('[data-layer="executor"]') as HTMLElement;

    expect(card.querySelectorAll('.team-wfb-detail-row')).toHaveLength(4);
    expect(within(card).getByText('还有 2 项 · 点击查看')).toBeTruthy();

    fireEvent.click(card);
    const dialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('executor').label}节点详情`,
    });
    expect(dialog.querySelectorAll('.team-wfb-detail-row')).toHaveLength(6);
    expect(within(dialog).queryByText('还有 2 项 · 点击查看')).toBeNull();
  });

  it('卡片展示层级成员名与活跃数，点击后详情列出成员名单与概览', () => {
    const layerNodes: LayerNode[] = [
      {
        sessionId: 'dev-1',
        parentSessionId: 'root',
        roleLayer: 'executor',
        state: 'running',
        displayName: '前端开发者',
        title: '实现画布拖拽',
        substate: 'implementing',
      },
      {
        sessionId: 'dev-2',
        parentSessionId: 'root',
        roleLayer: 'executor',
        state: 'claimed',
        displayName: '后端开发者',
      },
      {
        sessionId: 'dev-3',
        parentSessionId: 'root',
        roleLayer: 'executor',
        state: 'completed',
        displayName: '测试开发者',
      },
    ];
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      layerNodes,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const card = container.querySelector('[data-layer="executor"]') as HTMLElement;
    const devChip = card.querySelector('.team-wfb-node__devs') as HTMLElement;
    const shelf = container.querySelector('[data-layer-shelf="executor"]') as HTMLElement;

    expect(devChip.textContent).toContain('活跃 2/3');
    expect(devChip.getAttribute('title')).toContain('前端开发者');
    expect(card.getAttribute('aria-label')).toContain('活跃成员 2/3 名');
    // 成员架直接摆在层级卡片下方：最多展示 3 名成员（头像首字 + 姓名 + 状态）
    expect(shelf.textContent).toContain('活跃 2 / 3');
    expect(shelf.textContent).toContain('前端开发者');
    expect(shelf.textContent).toContain('后端开发者');
    expect(shelf.textContent).toContain('测试开发者');
    // 活跃成员优先展示实时子状态（实现中），没有子状态时回落状态文案
    expect(shelf.textContent).toContain('实现中');
    expect(shelf.getAttribute('aria-label')).toBe('执行层成员：活跃 2 / 共 3 名');
    expect(shelf.querySelector('.team-wfb-members__head')?.getAttribute('title')).toContain(
      '前端开发者',
    );
    expect(shelf.querySelectorAll('.team-wfb-member')).toHaveLength(3);
    expect(shelf.style.top).toBe('408px');

    fireEvent.click(shelf);
    const dialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('executor').label}节点详情`,
    });
    expect(within(dialog).getByText('活跃 2 / 共 3')).toBeTruthy();
    expect(within(dialog).getByText('活跃成员')).toBeTruthy();
    const list = within(dialog).getByLabelText(`${getWorkflowLayer('executor').label}成员列表`);
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(within(list).getByText('前端开发者')).toBeTruthy();
    expect(within(list).getByText('执行中')).toBeTruthy();
    expect(within(list).getByText('实现画布拖拽')).toBeTruthy();
    expect(within(dialog).getByText('诊断 · 无阻塞')).toBeTruthy();
    expect(within(dialog).queryByText('错误诊断简报')).toBeNull();
  });

  it('团队编制成员即使暂无会话也显示为待命成员', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      rosterSlots: [
        {
          id: 'slot-qa',
          layer: 'tester',
          displayName: '测试工程师',
          specialty: 'qa',
          personaKey: 'qa',
        },
      ],
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const card = container.querySelector('[data-layer="tester"]') as HTMLElement;

    expect(card.querySelector('.team-wfb-node__devs')?.textContent).toContain('活跃 0/1');
    const shelf = container.querySelector('[data-layer-shelf="tester"]') as HTMLElement;
    expect(shelf.textContent).toContain('测试工程师');
    expect(shelf.textContent).toContain('待命');
    expect(shelf.textContent).not.toContain('还有');

    fireEvent.click(shelf);
    const dialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('tester').label}节点详情`,
    });
    const list = within(dialog).getByLabelText(`${getWorkflowLayer('tester').label}成员列表`);
    expect(within(list).getByText('测试工程师')).toBeTruthy();
    expect(within(list).getByText('待命')).toBeTruthy();
  });

  it('成员超过 5 名时成员架折叠其余成员并提示点击查看', () => {
    const layerNodes: LayerNode[] = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `m-${index + 1}`,
      parentSessionId: 'root',
      roleLayer: 'executor',
      state: index === 0 ? 'running' : 'completed',
      displayName: `成员 ${index + 1}`,
    }));
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      layerNodes,
    });
    const { container } = render(<TeamWorkflowBoard model={model} />);
    const shelf = container.querySelector('[data-layer-shelf="executor"]') as HTMLElement;

    expect(shelf.querySelectorAll('.team-wfb-member')).toHaveLength(4);
    expect(shelf.textContent).toContain('还有 2 名成员 · 点击查看');
  });

  it('点击成员架上的具体成员查看其详细对话，并可返回层级详情', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      selectedTeam: null,
      layerNodes: [
        {
          sessionId: 'dev-1',
          parentSessionId: 'root',
          roleLayer: 'executor',
          state: 'running',
          displayName: '前端开发者',
          title: '实现画布拖拽',
          substate: 'implementing',
        },
        {
          sessionId: 'dev-2',
          parentSessionId: 'root',
          roleLayer: 'executor',
          state: 'claimed',
          displayName: '后端开发者',
        },
      ],
      layerMessages: [
        layerMessages({
          layer: 'executor',
          displayName: '前端开发者',
          sessionIds: ['dev-1'],
          messages: [
            chatMessage({ id: 'm1', role: 'user', content: '帮我实现画布拖拽' }),
            chatMessage({ id: 'm2', role: 'assistant', content: '已完成拖拽交互实现' }),
          ],
          streamingMessage: chatMessage({
            id: 'st',
            role: 'assistant',
            content: '正在实时输出后续步骤',
          }),
        }),
        layerMessages({
          layer: 'executor',
          displayName: '后端开发者',
          sessionIds: ['dev-2'],
          messages: [chatMessage({ id: 'm3', role: 'assistant', content: '后端接口已就绪' })],
        }),
      ],
    });
    render(<TeamWorkflowBoard model={model} />);

    fireEvent.click(screen.getByRole('button', { name: '查看前端开发者的详细对话' }));
    const dialog = screen.getByRole('dialog', { name: '前端开发者详细对话' });
    expect(within(dialog).getByText('详细对话')).toBeTruthy();
    expect(within(dialog).getByText('帮我实现画布拖拽')).toBeTruthy();
    expect(within(dialog).getByText('已完成拖拽交互实现')).toBeTruthy();
    expect(within(dialog).getByText('正在实时输出后续步骤')).toBeTruthy();
    expect(within(dialog).getByText('实时输出中')).toBeTruthy();
    expect(within(dialog).getByText('共 3 条消息')).toBeTruthy();
    expect(within(dialog).queryByText('后端接口已就绪')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '返回层级详情' }));
    const layerDialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('executor').label}节点详情`,
    });
    expect(within(layerDialog).getByText('成员')).toBeTruthy();
    // 在层级详情的成员列表里也能点进成员对话
    fireEvent.click(within(layerDialog).getByRole('button', { name: '查看后端开发者的详细对话' }));
    const backendDialog = screen.getByRole('dialog', { name: '后端开发者详细对话' });
    expect(within(backendDialog).getByText('后端接口已就绪')).toBeTruthy();
  });

  it('详情浮层可拖动位置并从四边调整大小，支持向上 / 向左扩展', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1708 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 1147 });
    stage.getBoundingClientRect = () =>
      ({
        bottom: 1147,
        height: 1147,
        left: 0,
        right: 1708,
        top: 0,
        width: 1708,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    fireEvent(window, new Event('resize'));

    fireEvent.click(container.querySelector('[data-layer="executor"]') as HTMLElement);
    const frame = container.querySelector('.team-wfb-inspector-frame') as HTMLElement;
    expect(frame.style.left).toBe('1376px');
    expect(frame.style.width).toBe('320px');
    const initialTop = Number.parseFloat(frame.style.top);
    const initialHeight = Number.parseFloat(frame.style.height);
    expect(initialTop).toBeGreaterThan(100);
    expect(initialHeight).toBe(1147 - initialTop - 64);

    // 拖左上角：向左、向上扩展（上 / 左边缘可拖动）
    const nwHandle = frame.querySelector('[data-resize-dir="nw"]') as HTMLElement;
    fireEvent.pointerDown(nwHandle, { button: 0, clientX: 1376, clientY: initialTop });
    fireEvent.pointerMove(window, { clientX: 1276, clientY: initialTop - 40 });
    fireEvent.pointerUp(window, { clientX: 1276, clientY: initialTop - 40 });
    expect(frame.style.left).toBe('1276px');
    expect(frame.style.top).toBe(`${initialTop - 40}px`);
    expect(frame.style.width).toBe('420px');
    expect(frame.style.height).toBe(`${initialHeight + 40}px`);

    // 拖标题栏移动浮层（可向上、向左移动）
    const head = frame.querySelector('.team-wfb-insp__head') as HTMLElement;
    fireEvent.pointerDown(head, { button: 0, clientX: 1276, clientY: initialTop - 40 });
    fireEvent.pointerMove(window, { clientX: 1176, clientY: initialTop - 80 });
    fireEvent.pointerUp(window, { clientX: 1176, clientY: initialTop - 80 });
    expect(frame.style.left).toBe('1176px');
    expect(frame.style.top).toBe(`${initialTop - 80}px`);
  });

  it('Esc 关闭全部团队动态浮层', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [entry({ id: 'e1' })],
      selectedTeam: null,
    });
    render(<TeamWorkflowBoard model={model} />);
    fireEvent.click(screen.getByRole('button', { name: '查看全部团队动态' }));
    expect(screen.getByRole('dialog', { name: '全部团队动态' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '全部团队动态' })).toBeNull();
  });
});

describe('TeamWorkflowBoard · 拖拽与视图交互', () => {
  it('拖动卡片改变位置并显示吸附参考线，拖动后的点击不误触详情', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const card = container.querySelector('[data-layer="pm1"]') as HTMLElement;
    expect(card.style.left).toBe('260px');

    fireEvent.pointerDown(card, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 110, clientY: 100 });
    expect(container.querySelectorAll('.team-wfb-guide')).toHaveLength(1);
    expect(card.className).toContain('is-dragging');
    fireEvent.pointerUp(window, { clientX: 110, clientY: 100 });

    expect(card.style.left).toBe('270px');
    expect(container.querySelectorAll('.team-wfb-guide')).toHaveLength(0);
    fireEvent.click(card);
    expect(screen.queryByRole('dialog')).toBeNull();

    const saved = JSON.parse(
      window.localStorage.getItem('teamV2.workflowCanvas.layout') ?? '{}',
    ) as { pm1?: { x?: number } };
    expect(saved.pm1?.x).toBe(270);
  });

  it('左上角卡片可自由拖到画布左上角之外（无边界限制）', () => {
    window.localStorage.setItem(
      'teamV2.workflowCanvas.view',
      JSON.stringify({ fitMode: false, panX: 100, panY: 80, scale: 0.5 }),
    );
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1000 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 });
    const card = container.querySelector('[data-layer="reception"]') as HTMLElement;
    expect(card.style.left).toBe('40px');
    expect(card.style.top).toBe('0px');

    fireEvent.pointerDown(card, { button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(window, { clientX: 0, clientY: 0 });
    fireEvent.pointerUp(window, { clientX: 0, clientY: 0 });

    // 拖动 300px（scale 0.5 → 600 世界像素）：不再被世界 / 视口边界卡住
    expect(card.style.left).toBe('-560px');
    expect(card.style.top).toBe('-600px');
    // 小地图里的卡片方块贴边显示，不被负坐标裁掉
    const minimapBlock = container.querySelector(
      '[data-wfb-minimap-id="reception"]',
    ) as HTMLElement;
    expect(minimapBlock.style.left).toBe('0%');
    expect(minimapBlock.style.top).toBe('0%');
  });

  it('拖到世界左上角之外的卡片位置在重新挂载后保留', () => {
    window.localStorage.setItem(
      'teamV2.workflowCanvas.layout',
      JSON.stringify({ reception: { x: -180, y: -120 } }),
    );
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const card = container.querySelector('[data-layer="reception"]') as HTMLElement;
    expect(card.style.left).toBe('-180px');
    expect(card.style.top).toBe('-120px');
  });

  it('拖拽后的卡片布局在重新挂载后恢复', () => {
    const first = render(<TeamWorkflowBoard model={emptyModel()} />);
    const card = first.container.querySelector('[data-layer="pm1"]') as HTMLElement;
    fireEvent.pointerDown(card, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 110, clientY: 100 });
    fireEvent.pointerUp(window, { clientX: 110, clientY: 100 });
    expect(card.style.left).toBe('270px');
    first.unmount();

    const second = render(<TeamWorkflowBoard model={emptyModel()} />);
    const restored = second.container.querySelector('[data-layer="pm1"]') as HTMLElement;
    expect(restored.style.left).toBe('270px');
  });

  it('中键拖动与空格 + 拖动在卡片上平移画布，不移动卡片', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1000 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 });
    const card = container.querySelector('[data-layer="pm1"]') as HTMLElement;
    const world = container.querySelector('.team-wfb-world') as HTMLElement;

    fireEvent.pointerDown(card, { button: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 124, clientY: 100 });
    fireEvent.pointerUp(window, { clientX: 124, clientY: 100 });
    expect(card.style.left).toBe('260px');
    expect(world.style.left).toBe('24px');
    expect(world.style.top).toBe('0px');

    fireEvent.keyDown(window, { code: 'Space', key: ' ' });
    fireEvent.pointerDown(card, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 100, clientY: 130 });
    fireEvent.pointerUp(window, { clientX: 100, clientY: 130 });
    fireEvent.keyUp(window, { code: 'Space', key: ' ' });
    expect(card.style.left).toBe('260px');
    expect(world.style.left).toBe('24px');
    expect(world.style.top).toBe('30px');
  });

  it('小地图空白区域按下并拖动直接平移视口', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1000 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 });
    const map = container.querySelector('.team-wfb-minimap__map') as HTMLElement;
    map.getBoundingClientRect = () =>
      ({
        bottom: 68,
        height: 68,
        left: 0,
        right: 118,
        top: 0,
        width: 118,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const world = container.querySelector('.team-wfb-world') as HTMLElement;

    fireEvent.pointerDown(map, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 50 });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 50 });
    expect(`${world.style.left} ${world.style.top}`).not.toBe('0px 0px');
  });

  it('缩放按钮、键盘加减号与适应画布联动', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1000 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 });
    stage.getBoundingClientRect = () =>
      ({
        bottom: 600,
        height: 600,
        left: 0,
        right: 1000,
        top: 0,
        width: 1000,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    fireEvent(window, new Event('resize'));

    expect(screen.getByText('68%')).toBeTruthy();
    expect(container.querySelector('.team-wfb-minimap__viewport')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '放大画布' }));
    expect(screen.getByText('78%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '缩小画布' }));
    expect(screen.getByText('68%')).toBeTruthy();

    fireEvent.keyDown(stage, { key: '+' });
    expect(screen.getByText('78%')).toBeTruthy();
    fireEvent.keyDown(stage, { key: '0' });
    expect(screen.getByText('68%')).toBeTruthy();

    const world = container.querySelector('.team-wfb-world') as HTMLElement;
    const leftBefore = world.style.left;
    fireEvent.keyDown(stage, { key: 'ArrowLeft' });
    expect(world.style.left).not.toBe(leftBefore);

    fireEvent.click(screen.getByRole('button', { name: '重置布局' }));
    expect(screen.getByText('68%')).toBeTruthy();
  });

  it('手动缩放后的视图在重新挂载后恢复', async () => {
    const first = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = first.container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1000 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 });
    stage.getBoundingClientRect = () =>
      ({
        bottom: 600,
        height: 600,
        left: 0,
        right: 1000,
        top: 0,
        width: 1000,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    fireEvent(window, new Event('resize'));
    fireEvent.click(screen.getByRole('button', { name: '放大画布' }));
    expect(screen.getByText('78%')).toBeTruthy();
    await new Promise((resolve) => window.setTimeout(resolve, 200));
    first.unmount();

    render(<TeamWorkflowBoard model={emptyModel()} />);
    expect(screen.getByText('78%')).toBeTruthy();
  });
});

describe('TeamWorkflowBoard · 浮层信息密度', () => {
  it('全部团队动态浮层展示条目详情与建议动作', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [
        entry({
          id: 'e1',
          layer: 'pm1',
          layerLabel: '规划',
          title: '等待你的回复',
          summary: '需要你补充仓库与部署约束',
          detail: '仓库地址是什么？',
          actions: ['回答澄清问题'],
        }),
      ],
      selectedTeam: null,
    });
    render(<TeamWorkflowBoard model={model} />);
    fireEvent.click(screen.getByRole('button', { name: '查看全部团队动态' }));
    const dialog = screen.getByRole('dialog', { name: '全部团队动态' });
    expect(within(dialog).getByText('仓库地址是什么？')).toBeTruthy();
    expect(within(dialog).getByText('回答澄清问题')).toBeTruthy();
  });

  it('节点详情错误诊断展示失败元数据与请求摘要', () => {
    const model = buildTeamWorkflowBoardModel({
      entries: [],
      failedHandoffs: [
        handoff({
          id: 'fail-meta',
          state: 'failed',
          toRoleLayer: 'pm1',
          failureReason: '规划生成超时',
          summary: '拆分任务并生成计划',
          retryCount: 2,
          recoverableFailure: true,
          dismissableFailure: true,
        }),
      ],
      selectedTeam: null,
    });
    const { container } = render(
      <TeamWorkflowBoard model={model} onDismissFailed={() => undefined} />,
    );
    fireEvent.click(container.querySelector('[data-layer="pm1"]') as HTMLElement);
    const dialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('pm1').label}节点详情`,
    });
    expect(within(dialog).getByText('请求摘要：拆分任务并生成计划')).toBeTruthy();
    expect(within(dialog).getByText('重试 ×2')).toBeTruthy();
    expect(within(dialog).getByText('可恢复')).toBeTruthy();
  });
});

describe('TeamWorkflowBoard · 手机端与触摸手势', () => {
  function setupMobileStage(container: HTMLElement) {
    const stage = container.querySelector('.team-wfb-stage') as HTMLElement;
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 375 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 812 });
    stage.getBoundingClientRect = () =>
      ({
        bottom: 812,
        height: 812,
        left: 0,
        right: 375,
        top: 0,
        width: 375,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    fireEvent(window, new Event('resize'));
    return stage;
  }

  it('375px 视口下默认适应画布完整容纳世界宽度，不再裁切', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    setupMobileStage(container);
    const world = container.querySelector('.team-wfb-world') as HTMLElement;
    const scale = Number(world.style.zoom);
    expect(scale).toBeGreaterThan(0);
    expect(scale).toBeLessThan(0.3);
    // world 的 left 会被 zoom 缩放：屏幕坐标 = left * scale
    const left = Number.parseFloat(world.style.left);
    expect(left * scale).toBeGreaterThanOrEqual(0);
    expect((left + 1380) * scale).toBeLessThanOrEqual(375 + 0.01);
    expect(screen.getByText(`${Math.round(scale * 100)}%`)).toBeTruthy();
  });

  it('单指触摸拖动平移画布', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = setupMobileStage(container);
    const world = container.querySelector('.team-wfb-world') as HTMLElement;
    const beforeLeft = world.style.left;
    fireEvent.pointerDown(stage, {
      pointerType: 'touch',
      pointerId: 11,
      button: 0,
      clientX: 100,
      clientY: 400,
    });
    fireEvent.pointerMove(window, {
      pointerType: 'touch',
      pointerId: 11,
      clientX: 150,
      clientY: 430,
    });
    fireEvent.pointerUp(window, {
      pointerType: 'touch',
      pointerId: 11,
      clientX: 150,
      clientY: 430,
    });
    expect(world.style.left).not.toBe(beforeLeft);
  });

  it('双指捏合缩放画布（触摸），并以两指中点锚定', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = setupMobileStage(container);
    const world = container.querySelector('.team-wfb-world') as HTMLElement;
    const zoomBefore = Number(world.style.zoom);

    fireEvent.pointerDown(stage, {
      pointerType: 'touch',
      pointerId: 21,
      button: 0,
      clientX: 100,
      clientY: 300,
    });
    fireEvent.pointerDown(stage, {
      pointerType: 'touch',
      pointerId: 22,
      button: 0,
      clientX: 200,
      clientY: 300,
    });
    expect(stage.className).toContain('is-pinching');

    fireEvent.pointerMove(window, {
      pointerType: 'touch',
      pointerId: 21,
      clientX: 50,
      clientY: 300,
    });
    fireEvent.pointerMove(window, {
      pointerType: 'touch',
      pointerId: 22,
      clientX: 250,
      clientY: 300,
    });
    const zoomAfter = Number(world.style.zoom);
    expect(zoomAfter).toBeCloseTo(zoomBefore * 2, 2);

    fireEvent.pointerUp(window, {
      pointerType: 'touch',
      pointerId: 21,
      clientX: 50,
      clientY: 300,
    });
    fireEvent.pointerUp(window, {
      pointerType: 'touch',
      pointerId: 22,
      clientX: 250,
      clientY: 300,
    });
    expect(stage.className).not.toContain('is-pinching');
  });

  it('捏合结束后剩下一根手指继续平移，旧卡片拖拽不会复活', () => {
    const { container } = render(<TeamWorkflowBoard model={emptyModel()} />);
    const stage = setupMobileStage(container);
    const card = container.querySelector('[data-layer="pm1"]') as HTMLElement;
    const world = container.querySelector('.team-wfb-world') as HTMLElement;

    // 第一根手指按在卡片上（开始卡片拖拽）
    fireEvent.pointerDown(card, {
      pointerType: 'touch',
      pointerId: 31,
      button: 0,
      clientX: 100,
      clientY: 400,
    });
    // 第二根手指落在画布空白处 → 进入捏合，取消卡片拖拽
    fireEvent.pointerDown(stage, {
      pointerType: 'touch',
      pointerId: 32,
      button: 0,
      clientX: 200,
      clientY: 400,
    });
    expect(stage.className).toContain('is-pinching');

    fireEvent.pointerMove(window, {
      pointerType: 'touch',
      pointerId: 31,
      clientX: 50,
      clientY: 400,
    });
    fireEvent.pointerMove(window, {
      pointerType: 'touch',
      pointerId: 32,
      clientX: 250,
      clientY: 400,
    });

    // 松开第二根手指，剩第一根 → 进入平移
    fireEvent.pointerUp(window, {
      pointerType: 'touch',
      pointerId: 32,
      clientX: 250,
      clientY: 400,
    });
    expect(stage.className).not.toContain('is-pinching');
    const leftBefore = world.style.left;
    fireEvent.pointerMove(window, {
      pointerType: 'touch',
      pointerId: 31,
      clientX: 70,
      clientY: 430,
    });
    expect(world.style.left).not.toBe(leftBefore);
    expect(card.style.left).toBe('260px');

    fireEvent.pointerUp(window, {
      pointerType: 'touch',
      pointerId: 31,
      clientX: 70,
      clientY: 430,
    });
  });
});
