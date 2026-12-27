// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffEntry, LayerNode } from '../../../../../stores/team/team-events.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import type { TeamDynamicEntry } from '../../shell/controls/team-dynamic-events.js';
import { getWorkflowLayer } from '../../shell/controls/team-workflow-canvas-model.js';
import { WorkflowCanvasTab, type WorkflowCanvasTabProps } from './WorkflowCanvasTab.js';

const mockState = vi.hoisted(() => ({
  dynamicEntries: [] as TeamDynamicEntry[],
  emittedLayers: [] as LayerMessages[],
}));

vi.mock('../../shell/controls/use-team-dynamic-entries.js', () => ({
  useTeamDynamicEntries: () => mockState.dynamicEntries,
}));

vi.mock('../../../conversation/TeamConversationView.js', () => ({
  TeamConversationView: (props: {
    sessionId: string;
    compact?: boolean;
    compactCurrentState?: boolean;
    composerEnabled?: boolean;
    onLayerMessagesChange?: (layers: LayerMessages[]) => void;
  }) => (
    <div
      data-compact={String(Boolean(props.compact))}
      data-composer-enabled={String(Boolean(props.composerEnabled))}
      data-current-state={String(Boolean(props.compactCurrentState))}
      data-session-id={props.sessionId}
      data-testid="conversation-mock"
    >
      <button type="button" onClick={() => props.onLayerMessagesChange?.(mockState.emittedLayers)}>
        上报层级消息
      </button>
    </div>
  ),
}));

function renderTab(overrides: Partial<WorkflowCanvasTabProps> = {}) {
  return render(
    <WorkflowCanvasTab
      scopeSessionId="root-1"
      receptionSessionId="reception-1"
      handoffs={[]}
      failedHandoffs={[]}
      selectedTeam={null}
      composerEnabled
      onBackToConversation={vi.fn()}
      {...overrides}
    />,
  );
}

function layerNode(overrides: Partial<LayerNode> & { sessionId: string }): LayerNode {
  return {
    parentSessionId: null,
    roleLayer: 'reception',
    state: 'idle',
    ...overrides,
  };
}

function handoff(overrides: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    fromRoleLayer: 'reception',
    id: 'handoff-1',
    state: 'completed',
    toRoleLayer: 'pm1',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

const originalClientWidthDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'clientWidth',
);

function stubTabWidth(width: number): () => void {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains('team-wfb-tab') ? width : 0;
    },
  });
  return () => {
    if (originalClientWidthDescriptor) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidthDescriptor);
    } else {
      delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  };
}

let restoreTabWidth: (() => void) | null = null;

beforeEach(() => {
  mockState.dynamicEntries = [];
  mockState.emittedLayers = [];
  window.localStorage.removeItem('teamV2.workflowCanvas.chatWidth');
  window.localStorage.removeItem('teamV2.workflowCanvas.chatOpen');
});

afterEach(() => {
  cleanup();
  restoreTabWidth?.();
  restoreTabWidth = null;
  vi.restoreAllMocks();
});

describe('WorkflowCanvasTab · 画布与对话面板', () => {
  it('左侧渲染真实画布，右侧内嵌主会话对话面板，可收起再展开', () => {
    const onBackToConversation = vi.fn();
    renderTab({ onBackToConversation });

    expect(screen.getByTestId('team-workflow-board')).toBeTruthy();
    const chat = screen.getByRole('complementary', { name: '画布内对话' });
    const conversation = within(chat).getByTestId('conversation-mock');
    expect(conversation.getAttribute('data-session-id')).toBe('reception-1');
    expect(conversation.getAttribute('data-compact')).toBe('true');
    expect(conversation.getAttribute('data-composer-enabled')).toBe('true');
    expect(conversation.getAttribute('data-current-state')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: '← 返回对话' }));
    expect(onBackToConversation).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '收起对话面板' }));
    expect(screen.queryByRole('complementary', { name: '画布内对话' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '显示对话' }));
    expect(screen.getByRole('complementary', { name: '画布内对话' })).toBeTruthy();
  });

  it('画布 tab 宽度不足 1200px 时默认收起对话面板，HUD「显示对话」可打开浮层', () => {
    restoreTabWidth = stubTabWidth(1100);
    renderTab();
    expect(screen.queryByRole('complementary', { name: '画布内对话' })).toBeNull();
    const toggle = screen.getByRole('button', { name: '显示对话' });
    expect(toggle.closest('.team-wfb-hud')).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByRole('complementary', { name: '画布内对话' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起对话面板' }));
    expect(screen.queryByRole('complementary', { name: '画布内对话' })).toBeNull();
  });

  it('画布 tab 宽度充足时默认停靠对话面板', () => {
    restoreTabWidth = stubTabWidth(1900);
    renderTab();
    expect(screen.getByRole('complementary', { name: '画布内对话' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '显示对话' })).toBeNull();
  });

  it('右侧对话面板可拖拽调宽、键盘微调、双击复位并持久化', () => {
    restoreTabWidth = stubTabWidth(1900);
    renderTab();
    const chat = screen.getByRole('complementary', { name: '画布内对话' });
    const resizer = screen.getByRole('separator', { name: '调整对话面板宽度' });
    expect(chat.style.width).toBe('520px');
    expect(resizer.getAttribute('aria-valuenow')).toBe('520');

    fireEvent.pointerDown(resizer, { button: 0, clientX: 1000 });
    fireEvent.pointerMove(window, { clientX: 900 });
    fireEvent.pointerUp(window, { clientX: 900 });
    expect(chat.style.width).toBe('620px');
    expect(resizer.getAttribute('aria-valuenow')).toBe('620');
    expect(window.localStorage.getItem('teamV2.workflowCanvas.chatWidth')).toBe('620');

    fireEvent.keyDown(resizer, { key: 'ArrowLeft' });
    expect(chat.style.width).toBe('644px');
    fireEvent.keyDown(resizer, { key: 'ArrowRight' });
    expect(chat.style.width).toBe('620px');

    fireEvent.doubleClick(resizer);
    expect(chat.style.width).toBe('520px');
    expect(resizer.getAttribute('aria-valuenow')).toBe('520');
  });

  it('对话面板的展开 / 收起状态在重新挂载后保持', () => {
    restoreTabWidth = stubTabWidth(1100);
    const first = renderTab();
    fireEvent.click(screen.getByRole('button', { name: '显示对话' }));
    expect(screen.getByRole('complementary', { name: '画布内对话' })).toBeTruthy();
    expect(window.localStorage.getItem('teamV2.workflowCanvas.chatOpen')).toBe('1');
    first.unmount();

    const second = renderTab();
    expect(screen.getByRole('complementary', { name: '画布内对话' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起对话面板' }));
    expect(screen.queryByRole('complementary', { name: '画布内对话' })).toBeNull();
    expect(window.localStorage.getItem('teamV2.workflowCanvas.chatOpen')).toBe('0');
    second.unmount();

    renderTab();
    expect(screen.queryByRole('complementary', { name: '画布内对话' })).toBeNull();
  });

  it('收起对话面板后会话仍保持挂载，层级消息继续同步到画布卡片', () => {
    mockState.emittedLayers = [
      {
        displayName: '规划师',
        isActive: false,
        layer: 'pm1',
        messages: [
          {
            content: '收起后仍上报',
            createdAt: 1_700_000_000_000,
            id: 'm1',
            role: 'assistant',
          },
        ],
        sessionIds: ['pm1-session'],
      },
    ];
    const { container } = renderTab();
    fireEvent.click(screen.getByRole('button', { name: '收起对话面板' }));
    expect(screen.queryByRole('complementary', { name: '画布内对话' })).toBeNull();
    const conversation = screen.getByTestId('conversation-mock');
    fireEvent.click(within(conversation).getByText('上报层级消息'));
    const card = container.querySelector('[data-layer="pm1"]') as HTMLElement;
    expect(card.getAttribute('aria-label')).toContain('1 条消息');
    expect(within(card).getByText('收起后仍上报')).toBeTruthy();
  });

  it('没有主会话 id 时不渲染对话面板与展开按钮', () => {
    renderTab({ receptionSessionId: null });
    expect(screen.getByTestId('team-workflow-board')).toBeTruthy();
    expect(screen.queryByRole('complementary', { name: '画布内对话' })).toBeNull();
    expect(screen.queryByRole('button', { name: '显示对话' })).toBeNull();
  });

  it('对话面板上报的层级消息实时同步到画布卡片与详情浮层', () => {
    mockState.emittedLayers = [
      {
        displayName: '规划师',
        isActive: false,
        layer: 'pm1',
        messages: [
          {
            content: '把需求拆成任务',
            createdAt: 1_700_000_000_000,
            id: 'm1',
            role: 'user',
          },
          {
            content: '已拆成三项任务',
            createdAt: 1_700_000_000_000,
            id: 'm2',
            role: 'assistant',
          },
        ],
        sessionIds: ['pm1-session'],
      },
    ];
    const { container } = renderTab();
    const card = container.querySelector('[data-layer="pm1"]') as HTMLElement;
    expect(card.getAttribute('aria-label')).toContain('0 条消息');

    fireEvent.click(screen.getByRole('button', { name: '上报层级消息' }));
    expect(card.getAttribute('aria-label')).toContain('2 条消息');
    expect(within(card).getByText('已拆成三项任务')).toBeTruthy();

    fireEvent.click(card);
    const dialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('pm1').label}节点详情`,
    });
    expect(within(dialog).getByText('把需求拆成任务')).toBeTruthy();
    expect(within(dialog).getByText('已拆成三项任务')).toBeTruthy();
  });
});

describe('WorkflowCanvasTab · 真实数据接线', () => {
  it('优先使用实时团队动态，实时为空时用 handoff 兜底', () => {
    mockState.dynamicEntries = [
      {
        count: 1,
        eventLabel: '会话更新',
        id: 'live-1',
        layer: 'executor',
        layerLabel: '执行',
        summary: '来自实时流',
        timeLabel: '10:00',
        title: '实时动态',
        tone: 'info',
      },
    ];
    const first = renderTab({ handoffs: [handoff({ summary: '兜底动态' })] });
    const list = screen.getByLabelText('团队动态列表');
    expect(within(list).getByText('实时动态')).toBeTruthy();
    expect(within(list).queryByText(/兜底动态/)).toBeNull();
    first.unmount();

    mockState.dynamicEntries = [];
    renderTab({ handoffs: [handoff({ summary: '兜底动态' })] });
    const fallbackList = screen.getByLabelText('团队动态列表');
    expect(within(fallbackList).getByText('交接完成')).toBeTruthy();
    expect(within(fallbackList).getByText(/兜底动态/)).toBeTruthy();
  });

  it('layerNodes 按作用域过滤：仅作用域内节点影响画布层级状态', () => {
    const { container } = renderTab({
      layerNodes: [
        layerNode({ roleLayer: 'reception', sessionId: 'root-1', state: 'completed' }),
        layerNode({
          parentSessionId: 'root-1',
          roleLayer: 'pm1',
          sessionId: 'child-1',
          state: 'running',
        }),
        layerNode({
          parentSessionId: 'other-root',
          roleLayer: 'tester',
          sessionId: 'outsider-1',
          state: 'running',
        }),
      ],
    });

    expect(container.querySelector('[data-layer="reception"]')?.getAttribute('data-status')).toBe(
      'done',
    );
    expect(container.querySelector('[data-layer="pm1"]')?.getAttribute('data-status')).toBe(
      'running',
    );
    expect(container.querySelector('[data-layer="tester"]')?.getAttribute('data-status')).toBe(
      'idle',
    );
  });

  it('失败诊断透传：卡片显示阻塞、对话进入当前态、重试与关闭回调生效', () => {
    const onRetryFailed = vi.fn();
    const onDismissFailed = vi.fn();
    const { container } = renderTab({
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
      onDismissFailed,
      onRetryFailed,
    });

    const conversation = screen.getByTestId('conversation-mock');
    expect(conversation.getAttribute('data-current-state')).toBe('true');
    const testerCard = container.querySelector('[data-layer="tester"]') as HTMLElement;
    expect(testerCard.getAttribute('aria-label')).toContain('阻塞 · 1 项失败');

    fireEvent.click(testerCard);
    const dialog = screen.getByRole('dialog', {
      name: `${getWorkflowLayer('tester').label}节点详情`,
    });
    expect(within(dialog).getByText('测试环境不可用')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: /一键重试失败任务/ }));
    expect(onRetryFailed).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭失败项 fail-tester' }));
    expect(onDismissFailed).toHaveBeenCalledWith(['fail-tester']);
  });
});
