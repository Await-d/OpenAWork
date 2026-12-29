import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useHandoffStore,
  useLayerStore,
  type HandoffEntry,
} from '../../../../../stores/team/team-events.js';
import { EMPTY_VIEW_DATA } from '../../data/team-runtime-reference-empty.js';
import { TeamRuntimeReferenceDataProvider } from '../../data/team-runtime-reference-context.js';
import type { AgentTeamsOfficeAgent } from '../../data/team-runtime-types.js';
import { OfficeThreeCanvas } from './OfficeThreeCanvas.js';
import { createStudioSharedState } from './team-studio/shared-state.js';

/** 对话面板 mock 向 3D 视图上报的 LayerMessages 夹具。 */
const conversationMock = vi.hoisted(() => ({
  layers: [] as unknown[],
  emit: false,
  callback: null as ((layers: unknown[]) => void) | null,
  renderCounts: {} as Record<string, number>,
}));

vi.mock('../../../conversation/TeamConversationView.js', () => ({
  TeamConversationView: (props: {
    sessionId: string;
    compact?: boolean;
    readOnly?: boolean;
    soloMode?: boolean;
    topBar?: unknown;
    composerEnabled?: boolean;
    classicWorkbench?: boolean;
    onLayerMessagesChange?: (layers: unknown[]) => void;
  }) => {
    if (props.onLayerMessagesChange) conversationMock.callback = props.onLayerMessagesChange;
    useEffect(() => {
      conversationMock.renderCounts[props.sessionId] =
        (conversationMock.renderCounts[props.sessionId] ?? 0) + 1;
      if (conversationMock.emit) props.onLayerMessagesChange?.(conversationMock.layers);
    }, [props]);
    return (
      <div
        data-testid="conversation-mock"
        data-session-id={props.sessionId}
        data-compact={String(Boolean(props.compact))}
        data-readonly={String(Boolean(props.readOnly))}
        data-solo={String(Boolean(props.soloMode))}
        data-topbar-null={String(props.topBar === null)}
        data-composer-enabled={String(Boolean(props.composerEnabled))}
        data-classic={String(Boolean(props.classicWorkbench))}
      />
    );
  },
}));

async function flushAnimationFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

const agents: AgentTeamsOfficeAgent[] = [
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
];

beforeEach(() => {
  window.localStorage.removeItem('teamV2.office3d.chatWidth');
  window.localStorage.removeItem('teamV2.office3d.chatOpen');
  useLayerStore.setState({ nodes: new Map() });
  useHandoffStore.setState({ handoffs: new Map() });
  conversationMock.layers = [];
  conversationMock.emit = false;
  conversationMock.callback = null;
  conversationMock.renderCounts = {};
});

afterEach(() => {
  cleanup();
  useLayerStore.setState({ nodes: new Map() });
  useHandoffStore.setState({ handoffs: new Map() });
  conversationMock.layers = [];
  conversationMock.emit = false;
  conversationMock.callback = null;
  conversationMock.renderCounts = {};
  vi.restoreAllMocks();
});

describe('OfficeThreeCanvas · 生产数据接线与回退', () => {
  it('渲染真实名册 / 选中卡片 / 顶栏，并在无 WebGL 时给出回退卡片', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: agents,
          topSummary: {
            title: '团队工作空间',
            memberCount: '2 成员',
            onlineCount: '2 在线',
            status: '运行中',
            description: '',
          },
          metricCards: [
            { icon: 'members', label: '成员', value: '2' },
            { icon: 'tasks', label: '任务', value: '1/3' },
            { icon: 'conversation', label: '汇报', value: '5' },
          ],
          footerStats: [
            { label: '总', value: '3' },
            { label: '运行', value: '1' },
            { label: '等待', value: '1' },
            { label: '异常', value: '0' },
          ],
          activityStats: { read: 3 },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle="共享会话 A"
          onSelectAgent={vi.fn()}
        />
      </TeamRuntimeReferenceDataProvider>,
    );

    expect(screen.getByText('共享会话 A')).toBeTruthy();
    expect(screen.getAllByText('负责人').length).toBeGreaterThan(0);
    expect(screen.getAllByText('研究员A').length).toBeGreaterThan(0);
    expect(screen.getByText('2 / 2 在线')).toBeTruthy();
    // 运行中且有人工作时，顶栏切换为蓝色「工作中 · N」提示。
    expect(screen.getByText('工作中 · 1')).toBeTruthy();
    expect(screen.getByRole('button', { name: /选择 负责人/ })).toBeTruthy();
    expect(screen.getByText('无法初始化 WebGL 1')).toBeTruthy();
    expect(screen.getByText('聚焦视角')).toBeTruthy();
  });

  it('成员详情卡的取消选择按钮会通知上层清空选中', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const onSelectAgent = vi.fn();
    render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: agents,
          topSummary: {
            title: '团队工作空间',
            memberCount: '2 成员',
            onlineCount: '2 在线',
            status: '运行中',
            description: '',
          },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle="共享会话 A"
          onSelectAgent={onSelectAgent}
        />
      </TeamRuntimeReferenceDataProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '取消选择' }));
    expect(onSelectAgent).toHaveBeenCalledWith('');
  });

  it('空数据时显示空名册占位与工作空间标题', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    render(
      <OfficeThreeCanvas
        selectedAgentId=""
        runtimeStatus={null}
        selectedSessionTitle={null}
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByText('团队工作空间')).toBeTruthy();
    expect(screen.getByText('当前会话暂无角色数据')).toBeTruthy();
    expect(screen.getByText('0 / 0 在线')).toBeTruthy();
  });

  it('协作指南按钮打开抽屉，展示协作内容与实时成员快照，可定位成员并收起', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const onSelectAgent = vi.fn();
    render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: agents,
          topSummary: {
            title: '团队工作空间',
            memberCount: '2 成员',
            onlineCount: '2 在线',
            status: '运行中',
            description: '',
          },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId=""
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={onSelectAgent}
        />
      </TeamRuntimeReferenceDataProvider>,
    );
    fireEvent.click(screen.getByTitle('查看团队协作指南'));
    const drawer = screen.getByRole('dialog', { name: '团队协作指南' });
    expect(drawer).toBeTruthy();
    expect(within(drawer).getByText(/四层协作链路/)).toBeTruthy();
    expect(within(drawer).getAllByText('规划层').length).toBeGreaterThan(0);
    expect(within(drawer).getAllByText('负责人').length).toBeGreaterThan(0);
    expect(within(drawer).getAllByText('研究员A').length).toBeGreaterThan(0);
    expect(within(drawer).queryByText(/WebGL 1 管线/)).toBeNull();

    // 成员行：关闭抽屉并聚焦该成员。
    fireEvent.click(within(drawer).getByTitle('聚焦 负责人'));
    expect(screen.queryByRole('dialog', { name: '团队协作指南' })).toBeNull();
    expect(onSelectAgent).toHaveBeenLastCalledWith('agent-lead');

    // 部门行：定位到该部门首位成员。
    fireEvent.click(screen.getByTitle('查看团队协作指南'));
    const reopened = screen.getByRole('dialog', { name: '团队协作指南' });
    fireEvent.click(within(reopened).getByTitle('定位到管控层成员'));
    expect(screen.queryByRole('dialog', { name: '团队协作指南' })).toBeNull();
    expect(onSelectAgent).toHaveBeenLastCalledWith('agent-research');

    // 关闭按钮。
    fireEvent.click(screen.getByTitle('查看团队协作指南'));
    fireEvent.click(screen.getByRole('button', { name: '关闭协作指南' }));
    expect(screen.queryByRole('dialog', { name: '团队协作指南' })).toBeNull();
  });

  it('默认仅展示显示设置（画质档位），?debug=1 时展开完整渲染实验室', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const { unmount } = render(
      <OfficeThreeCanvas
        selectedAgentId=""
        runtimeStatus="running"
        selectedSessionTitle={null}
        onSelectAgent={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle('显示 / 隐藏显示设置'));
    const displayPanel = screen.getByRole('complementary', { name: '显示设置' });
    expect(within(displayPanel).getByText('画质档位')).toBeTruthy();
    expect(within(displayPanel).queryByText('FBO PIPELINE')).toBeNull();
    expect(within(displayPanel).queryByRole('tab')).toBeNull();
    unmount();

    window.history.replaceState({}, '', '/?debug=1');
    try {
      render(
        <OfficeThreeCanvas
          selectedAgentId=""
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByTitle('显示 / 隐藏渲染实验室'));
      const lab = screen.getByRole('complementary', { name: '渲染实验室' });
      expect(within(lab).getByText('FBO PIPELINE')).toBeTruthy();
      expect(within(lab).getByRole('tab', { name: 'FBO 管线' })).toBeTruthy();
    } finally {
      window.history.replaceState({}, '', '/');
    }
  });

  it('参数变化派发 teamstudio:change：API 标 api、面板交互标 ui、重置标 reset，keys 仅含变更键', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const events: Array<{ source: string; keys: string[]; passStates: unknown[] }> = [];
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent).detail as {
        source: string;
        keys: string[];
        passStates: unknown[];
      };
      events.push({ source: detail.source, keys: detail.keys, passStates: detail.passStates });
    };
    window.addEventListener('teamstudio:change', listener);
    window.history.replaceState({}, '', '/?debug=1');
    render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: agents,
          topSummary: {
            title: '团队工作空间',
            memberCount: '2 成员',
            onlineCount: '2 在线',
            status: '运行中',
            description: '',
          },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
        />
      </TeamRuntimeReferenceDataProvider>,
    );
    expect(events).toHaveLength(0);

    const win = window as unknown as {
      TeamStudio?: {
        setParams(partial: { exposure?: number }): unknown;
        resetParams(): unknown;
      };
    };
    act(() => {
      win.TeamStudio?.setParams({ exposure: 1.4 });
    });
    expect(events.at(-1)).toMatchObject({ source: 'api', keys: ['exposure'] });
    expect(events.at(-1)?.passStates).toHaveLength(9);

    fireEvent.change(screen.getByLabelText('曝光 Exposure'), { target: { value: '1.2' } });
    expect(events.at(-1)).toMatchObject({ source: 'ui', keys: ['exposure'] });

    act(() => {
      win.TeamStudio?.resetParams();
    });
    expect(events.at(-1)).toMatchObject({ source: 'reset', keys: ['exposure'] });
    window.removeEventListener('teamstudio:change', listener);
    window.history.replaceState({}, '', '/');
  });

  it('挂载时暴露 window.TeamStudio API，卸载后清理', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const { unmount } = render(
      <OfficeThreeCanvas
        selectedAgentId=""
        runtimeStatus="running"
        selectedSessionTitle={null}
        onSelectAgent={vi.fn()}
      />,
    );
    const win = window as unknown as { TeamStudio?: { getParams(): { exposure: number } } };
    expect(win.TeamStudio).toBeTruthy();
    expect(win.TeamStudio?.getParams().exposure).toBe(1);
    unmount();
    expect(win.TeamStudio).toBeUndefined();
  });

  it('传入主会话后在 3D 视图右侧渲染同源对话面板，可收起 / 展开并调宽', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: agents,
          topSummary: {
            title: '团队工作空间',
            memberCount: '2 成员',
            onlineCount: '2 在线',
            status: '运行中',
            description: '',
          },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle="共享会话 A"
          onSelectAgent={vi.fn()}
          receptionSessionId="reception-1"
          composerEnabled
          classicWorkbench
        />
      </TeamRuntimeReferenceDataProvider>,
    );

    const chat = screen.getByRole('complementary', { name: '3D 视图对话' });
    const conversation = within(chat).getByTestId('conversation-mock');
    expect(conversation.getAttribute('data-session-id')).toBe('reception-1');
    expect(conversation.getAttribute('data-composer-enabled')).toBe('true');
    expect(conversation.getAttribute('data-compact')).toBe('true');
    expect(conversation.getAttribute('data-classic')).toBe('true');
    const toggle = screen.getByTitle('显示 / 隐藏对话');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '收起对话面板' }));
    expect(screen.queryByRole('complementary', { name: '3D 视图对话' })).toBeNull();
    expect(window.localStorage.getItem('teamV2.office3d.chatOpen')).toBe('0');

    fireEvent.click(toggle);
    expect(screen.getByRole('complementary', { name: '3D 视图对话' })).toBeTruthy();
    expect(window.localStorage.getItem('teamV2.office3d.chatOpen')).toBe('1');

    const resizer = screen.getByRole('separator', { name: '调整对话面板宽度' });
    expect(resizer.getAttribute('aria-valuenow')).toBe('400');
    fireEvent.keyDown(resizer, { key: 'ArrowLeft' });
    expect(resizer.getAttribute('aria-valuenow')).toBe('424');
    expect(window.localStorage.getItem('teamV2.office3d.chatWidth')).toBe('424');
  });

  it('未传主会话或 chatEnabled=false 时不渲染对话面板与顶栏对话按钮', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const first = render(
      <OfficeThreeCanvas
        selectedAgentId=""
        runtimeStatus="running"
        selectedSessionTitle={null}
        onSelectAgent={vi.fn()}
      />,
    );
    expect(screen.queryByRole('complementary', { name: '3D 视图对话' })).toBeNull();
    expect(screen.queryByTitle('显示 / 隐藏对话')).toBeNull();
    first.unmount();

    render(
      <OfficeThreeCanvas
        selectedAgentId=""
        runtimeStatus="running"
        selectedSessionTitle={null}
        onSelectAgent={vi.fn()}
        receptionSessionId="reception-1"
        composerEnabled
        chatEnabled={false}
      />,
    );
    expect(screen.queryByRole('complementary', { name: '3D 视图对话' })).toBeNull();
    expect(screen.queryByTitle('显示 / 隐藏对话')).toBeNull();
  });

  it('层级节点按部门归入圆桌名册与部门标签；选中扩展成员只在 3D 视图内生效', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    useLayerStore.setState({
      nodes: new Map([
        [
          's-exec-1',
          {
            sessionId: 's-exec-1',
            roleLayer: 'executor' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'executor:frontend',
            displayName: '前端实现',
            title: '实现圆桌视图',
          },
        ],
        [
          's-exec-2',
          {
            sessionId: 's-exec-2',
            roleLayer: 'executor' as const,
            parentSessionId: 'reception-1',
            state: 'pending' as const,
            personaKey: 'executor:backend',
            displayName: '接口联调',
            title: '补齐部门成员接口',
          },
        ],
      ]),
    });
    const onSelectAgent = vi.fn();
    const { container } = render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: agents,
          topSummary: {
            title: '团队工作空间',
            memberCount: '4 成员',
            onlineCount: '3 在线',
            status: '运行中',
            description: '',
          },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle="共享会话 A"
          onSelectAgent={onSelectAgent}
        />
      </TeamRuntimeReferenceDataProvider>,
    );

    // 部门标签：固定 4 个部门，执行层 = 2 个层级节点 = 2 人（夹具只含 pm1 / pm2 两名绑定成员）。
    const deptTags = Array.from(container.querySelectorAll('.team-studio__dept-tag'));
    expect(deptTags.map((el) => el.getAttribute('data-department'))).toEqual([
      'pm1',
      'pm2',
      'executor',
      'reviewer',
    ]);
    expect(deptTags[2]?.textContent).toContain('执行层');
    expect(deptTags[2]?.textContent).toContain('2 人');
    expect(deptTags[0]?.textContent).toContain('1 人');

    // 名册按部门分组：执行层分组包含 2 名层级节点成员。
    const roster = screen.getByRole('complementary', { name: '团队名册' });
    const execGroup = roster.querySelector('section[aria-label="执行层（2 人）"]') as HTMLElement;
    expect(execGroup).toBeTruthy();
    expect(within(execGroup).getAllByRole('button')).toHaveLength(2);
    expect(within(execGroup).getByText('前端实现')).toBeTruthy();
    expect(within(execGroup).getByText('接口联调')).toBeTruthy();

    // 点击扩展成员行：仅在 3D 视图内局部选中，不通知父级；选中卡片展示部门与任务。
    fireEvent.click(within(execGroup).getByRole('button', { name: /前端实现/ }));
    expect(onSelectAgent).not.toHaveBeenCalled();
    const card = container.querySelector('.ts-sel-card') as HTMLElement;
    expect(within(card).getByText('前端实现')).toBeTruthy();
    expect(within(card).getByText('执行层')).toBeTruthy();
    expect(within(card).getByText(/实现圆桌视图/)).toBeTruthy();

    // 点击角色绑定成员行：正常通知父级 selectedAgentId。
    fireEvent.click(within(roster).getByRole('button', { name: /负责人/ }));
    expect(onSelectAgent).toHaveBeenCalledWith('agent-lead');
  });

  it('团队编制模式：部门成员展示 AI 创建的角色名称，父级角色选中映射到部门成员，AI 重命名实时生效', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const roster = [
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
      {
        id: 'reviewer-code',
        layer: 'reviewer',
        specialty: 'code-review',
        displayName: '代码评审员',
        personaKey: 'reviewer:code-review',
      },
    ];
    const buildData = (slots: typeof roster) => ({
      ...EMPTY_VIEW_DATA,
      officeAgents: agents,
      sessions: [
        {
          id: 'reception-1',
          metadataJson: JSON.stringify({ teamDefinition: { memberSlots: slots } }),
          parentSessionId: null,
          roleLayer: 'reception',
          stateStatus: 'running',
          title: '主会话',
          updatedAt: '2026-12-25T00:00:00.000Z',
          workspacePath: null,
        },
      ],
      topSummary: {
        title: '团队工作空间',
        memberCount: '4 成员',
        onlineCount: '2 在线',
        status: '运行中',
        description: '',
      },
    });
    useLayerStore.setState({
      nodes: new Map([
        [
          's-exec-1',
          {
            sessionId: 's-exec-1',
            roleLayer: 'executor' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'executor:frontend',
            displayName: '前端开发者',
            title: '实现圆桌视图',
          },
        ],
      ]),
    });
    const onSelectAgent = vi.fn();
    const { container, rerender } = render(
      <TeamRuntimeReferenceDataProvider value={buildData(roster)}>
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={onSelectAgent}
          receptionSessionId="reception-1"
        />
      </TeamRuntimeReferenceDataProvider>,
    );

    // 名册只包含编制成员（AI 创建的名称），不包含角色绑定标签「负责人」。
    const rosterEl = screen.getByRole('complementary', { name: '团队名册' });
    expect(within(rosterEl).getByText('产品规划师')).toBeTruthy();
    expect(within(rosterEl).getByText('前端开发者')).toBeTruthy();
    expect(within(rosterEl).queryByText('负责人')).toBeNull();
    expect(within(rosterEl).getAllByRole('button')).toHaveLength(4);
    // 部门标签人数：规划 1 / 管控 0 / 执行 2 / 评审 1。
    const deptTags = Array.from(container.querySelectorAll('.team-studio__dept-tag'));
    expect(deptTags.map((el) => el.textContent)).toEqual([
      '规划层1 人',
      '管控层0 人',
      '执行层2 人',
      '评审层1 人',
    ]);
    // 父级选中的是角色绑定槽位 agent-lead（规划层）→ 映射到该部门首位编制成员「产品规划师」。
    const card = container.querySelector('.ts-sel-card') as HTMLElement;
    expect(within(card).getByText('产品规划师')).toBeTruthy();
    expect(within(card).getByText('产品规划')).toBeTruthy();
    expect(within(card).getByText('规划层')).toBeTruthy();

    // 点击执行层成员：局部选中，不通知父级；卡片显示 AI 名称 / 部门 / 专长 / 任务。
    fireEvent.click(within(rosterEl).getByRole('button', { name: /前端开发者/ }));
    expect(onSelectAgent).not.toHaveBeenCalled();
    expect(within(card).getByText('前端开发者')).toBeTruthy();
    expect(within(card).getByText('执行层')).toBeTruthy();
    expect(within(card).getByText('前端')).toBeTruthy();
    expect(within(card).getByText(/实现圆桌视图/)).toBeTruthy();

    // AI 重命名编制成员：名册、选中卡片与 3D 标签同步新名称。
    rerender(
      <TeamRuntimeReferenceDataProvider
        value={buildData(
          roster.map((slot) =>
            slot.id === 'executor-frontend' ? { ...slot, displayName: '前端架构师' } : slot,
          ),
        )}
      >
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={onSelectAgent}
          receptionSessionId="reception-1"
        />
      </TeamRuntimeReferenceDataProvider>,
    );
    expect(within(rosterEl).getByText('前端架构师')).toBeTruthy();
    expect(within(card).getByText('前端架构师')).toBeTruthy();
    expect(
      container.querySelector('.team-studio__tag[data-agent="executor:frontend"]')?.textContent,
    ).toContain('前端架构师');
  });

  it('同部门同名成员：名册 / 3D 标签 / 选中卡展示带序号的消歧名称', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const roster = [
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
    const { container } = render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: [],
          sessions: [
            {
              id: 'reception-1',
              metadataJson: JSON.stringify({ teamDefinition: { memberSlots: roster } }),
              parentSessionId: null,
              roleLayer: 'reception',
              stateStatus: 'running',
              title: '主会话',
              updatedAt: '2026-12-25T00:00:00.000Z',
              workspacePath: null,
            },
          ],
          topSummary: {
            title: '团队工作空间',
            memberCount: '2 成员',
            onlineCount: '0 在线',
            status: '待命中',
            description: '',
          },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId=""
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
          receptionSessionId="reception-1"
        />
      </TeamRuntimeReferenceDataProvider>,
    );
    const rosterEl = screen.getByRole('complementary', { name: '团队名册' });
    expect(within(rosterEl).getByText('全栈工程师 #1')).toBeTruthy();
    expect(within(rosterEl).getByText('全栈工程师 #2')).toBeTruthy();
    expect(
      container.querySelector('.team-studio__tag[data-agent="executor:a"]')?.textContent,
    ).toContain('全栈工程师 #1');
    expect(
      container.querySelector('.team-studio__tag[data-agent="executor:b"]')?.textContent,
    ).toContain('全栈工程师 #2');

    fireEvent.click(within(rosterEl).getByRole('button', { name: /全栈工程师 #2/ }));
    const card = container.querySelector('.ts-sel-card') as HTMLElement;
    expect(within(card).getByText('全栈工程师 #2')).toBeTruthy();
  });

  it('同一 personaKey 的多个运行中会话在 3D 视图各自成成员，可分别选中查看对应会话', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const roster = [
      {
        id: 'executor-frontend',
        layer: 'executor',
        specialty: 'frontend',
        displayName: '前端开发者',
        personaKey: 'executor:frontend',
      },
    ];
    useLayerStore.setState({
      nodes: new Map([
        [
          's-1',
          {
            sessionId: 's-1',
            roleLayer: 'executor' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'executor:frontend',
            displayName: '前端开发者',
            title: '任务一',
          },
        ],
        [
          's-2',
          {
            sessionId: 's-2',
            roleLayer: 'executor' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'executor:frontend',
            displayName: '前端开发者',
            title: '任务二',
          },
        ],
      ]),
    });
    const { container } = render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: [],
          sessions: [
            {
              id: 'reception-1',
              metadataJson: JSON.stringify({ teamDefinition: { memberSlots: roster } }),
              parentSessionId: null,
              roleLayer: 'reception',
              stateStatus: 'running',
              title: '主会话',
              updatedAt: '2026-12-25T00:00:00.000Z',
              workspacePath: null,
            },
          ],
          topSummary: {
            title: '团队工作空间',
            memberCount: '2 成员',
            onlineCount: '2 在线',
            status: '运行中',
            description: '',
          },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId=""
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
          receptionSessionId="reception-1"
        />
      </TeamRuntimeReferenceDataProvider>,
    );
    const rosterEl = screen.getByRole('complementary', { name: '团队名册' });
    expect(within(rosterEl).getByText('前端开发者 #1')).toBeTruthy();
    expect(within(rosterEl).getByText('前端开发者 #2')).toBeTruthy();
    expect(container.querySelectorAll('.team-studio__tag')).toHaveLength(2);
    expect(
      container.querySelector('.team-studio__tag[data-agent="executor:frontend"]')?.textContent,
    ).toContain('前端开发者 #1');
    expect(
      container.querySelector('.team-studio__tag[data-agent="layer:executor:s-2"]')?.textContent,
    ).toContain('前端开发者 #2');

    fireEvent.click(within(rosterEl).getByRole('button', { name: /前端开发者 #2/ }));
    await waitFor(() => {
      expect(
        container.querySelector('[data-testid="conversation-mock"][data-session-id="s-2"]'),
      ).toBeTruthy();
    });
  });

  it('成员实时动作与最新对话：substate 显示为动作，对话面板上报的最新消息 / 流式状态显示在名册、3D 标签与选中卡', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const roster = [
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
    ];
    const buildData = () => ({
      ...EMPTY_VIEW_DATA,
      officeAgents: agents,
      sessions: [
        {
          id: 'reception-1',
          metadataJson: JSON.stringify({ teamDefinition: { memberSlots: roster } }),
          parentSessionId: null,
          roleLayer: 'reception',
          stateStatus: 'running',
          title: '主会话',
          updatedAt: '2026-12-25T00:00:00.000Z',
          workspacePath: null,
        },
      ],
      topSummary: {
        title: '团队工作空间',
        memberCount: '2 成员',
        onlineCount: '2 在线',
        status: '运行中',
        description: '',
      },
    });
    useLayerStore.setState({
      nodes: new Map([
        [
          's-pm1',
          {
            sessionId: 's-pm1',
            roleLayer: 'pm1' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'pm1:product-planning',
            displayName: '产品规划师',
            title: '拆解迭代目标',
            substate: 'drafting_plan',
          },
        ],
        [
          's-exec',
          {
            sessionId: 's-exec',
            roleLayer: 'executor' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'executor:frontend',
            displayName: '前端开发者',
            title: '实现圆桌视图',
            substate: 'implementing',
          },
        ],
      ]),
    });
    conversationMock.emit = true;
    conversationMock.layers = [
      {
        sessionIds: ['s-pm1'],
        layer: 'pm1',
        displayName: '产品规划师',
        messages: [
          { id: 'm-u1', role: 'user', content: '开始规划' },
          { id: 'm-a1', role: 'assistant', content: '已完成需求梳理，下一步拆解任务' },
        ],
      },
      {
        sessionIds: ['s-exec'],
        layer: 'executor',
        displayName: '前端开发者',
        messages: [],
        streamingMessage: {
          id: 'stream-1',
          role: 'assistant',
          content: '正在实现部门圆桌标签避让',
        },
      },
    ];
    const { container, rerender } = render(
      <TeamRuntimeReferenceDataProvider value={buildData()}>
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
          receptionSessionId="reception-1"
        />
      </TeamRuntimeReferenceDataProvider>,
    );

    await flushAnimationFrame();
    const rosterEl = screen.getByRole('complementary', { name: '团队名册' });
    const plannerRow = within(rosterEl).getByRole('button', { name: /产品规划师/ });
    expect(within(plannerRow).getByText('产品规划 · 草拟计划')).toBeTruthy();
    expect(within(plannerRow).getByText('已完成需求梳理，下一步拆解任务')).toBeTruthy();
    const frontRow = within(rosterEl).getByRole('button', { name: /前端开发者/ });
    expect(within(frontRow).getByText('前端 · 实现中')).toBeTruthy();
    expect(within(frontRow).getByText('正在实现部门圆桌标签避让')).toBeTruthy();
    expect(frontRow.className).toContain('is-streaming');

    // 3D 标签：实时动作常显。
    const plannerTag = container.querySelector(
      '.team-studio__tag[data-agent="pm1:product-planning"]',
    );
    expect(plannerTag?.textContent).toContain('产品规划师');
    expect(plannerTag?.textContent).toContain('草拟计划');
    const frontTag = container.querySelector('.team-studio__tag[data-agent="executor:frontend"]');
    expect(frontTag?.textContent).toContain('实现中');
    expect(frontTag?.classList.contains('is-streaming')).toBe(true);

    // 选中卡：实时动作 + 最新对话（流式）。
    fireEvent.click(frontRow);
    const card = container.querySelector('.ts-sel-card') as HTMLElement;
    expect(card.querySelector('.ts-sel-action')?.textContent).toContain('实时动作');
    expect(card.querySelector('.ts-sel-action')?.textContent).toContain('实现中');
    expect(card.querySelector('.ts-sel-msg')?.classList.contains('is-streaming')).toBe(true);
    expect(within(card).getByText('正在输入')).toBeTruthy();
    expect(within(card).getByText('正在实现部门圆桌标签避让')).toBeTruthy();

    // 流式结束后：回落到最新一条消息，正在输入与流式态消失。
    conversationMock.layers = [
      {
        sessionIds: ['s-exec'],
        layer: 'executor',
        displayName: '前端开发者',
        messages: [{ id: 'm-a2', role: 'assistant', content: '已完成标签避让' }],
      },
    ];
    act(() => {
      conversationMock.callback?.(conversationMock.layers);
    });
    await flushAnimationFrame();
    expect(within(card).getByText('已完成标签避让')).toBeTruthy();
    expect(within(card).queryByText('正在输入')).toBeNull();
    expect(card.querySelector('.ts-sel-msg')?.classList.contains('is-streaming')).toBe(false);
    expect(frontRow.className).not.toContain('is-streaming');
    expect(
      container
        .querySelector('.team-studio__tag[data-agent="executor:frontend"]')
        ?.classList.contains('is-streaming'),
    ).toBe(false);
  });

  it('查看成员时在主对话左侧复用只读会话视图加载该成员的会话，并在切换/关闭时卸载', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const roster = [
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
    ];
    const buildData = () => ({
      ...EMPTY_VIEW_DATA,
      officeAgents: agents,
      sessions: [
        {
          id: 'reception-1',
          metadataJson: JSON.stringify({ teamDefinition: { memberSlots: roster } }),
          parentSessionId: null,
          roleLayer: 'reception',
          stateStatus: 'running',
          title: '主会话',
          updatedAt: '2026-12-25T00:00:00.000Z',
          workspacePath: null,
        },
      ],
      topSummary: {
        title: '团队工作空间',
        memberCount: '2 成员',
        onlineCount: '2 在线',
        status: '运行中',
        description: '',
      },
    });
    useLayerStore.setState({
      nodes: new Map([
        [
          's-pm1',
          {
            sessionId: 's-pm1',
            roleLayer: 'pm1' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'pm1:product-planning',
            displayName: '产品规划师',
            title: '拆解迭代目标',
            substate: 'drafting_plan',
          },
        ],
        [
          's-exec',
          {
            sessionId: 's-exec',
            roleLayer: 'executor' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'executor:frontend',
            displayName: '前端开发者',
            title: '实现圆桌视图',
            substate: 'implementing',
          },
        ],
      ]),
    });
    conversationMock.emit = true;
    conversationMock.layers = [
      {
        sessionIds: ['s-pm1'],
        layer: 'pm1',
        displayName: '产品规划师',
        messages: [
          { id: 'p1', role: 'user', content: '请拆解目标' },
          { id: 'p2', role: 'assistant', content: '已完成需求梳理' },
        ],
      },
      {
        sessionIds: ['s-exec'],
        layer: 'executor',
        displayName: '前端开发者',
        messages: [],
        streamingMessage: {
          id: 'st1',
          role: 'assistant',
          content: '正在实现圆桌标签避让',
        },
      },
    ];
    render(
      <TeamRuntimeReferenceDataProvider value={buildData()}>
        <OfficeThreeCanvas
          selectedAgentId=""
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
          receptionSessionId="reception-1"
        />
      </TeamRuntimeReferenceDataProvider>,
    );

    const chatPanel = screen.getByRole('complementary', { name: '3D 视图对话' });
    expect(screen.queryByRole('complementary', { name: '成员对话详情' })).toBeNull();

    const rosterEl = screen.getByRole('complementary', { name: '团队名册' });
    fireEvent.click(within(rosterEl).getByRole('button', { name: /前端开发者/ }));

    await flushAnimationFrame();
    const memberPanel = screen.getByRole('complementary', { name: '成员对话详情' });
    expect(within(memberPanel).getAllByText('前端开发者').length).toBeGreaterThan(0);
    expect(within(memberPanel).getByText('实现圆桌视图')).toBeTruthy();
    expect(within(memberPanel).getByText('正在实时输出')).toBeTruthy();
    // 面板位于主对话面板左侧（DOM 顺序在前）。
    const panels = screen.getAllByRole('complementary');
    expect(panels.indexOf(memberPanel)).toBeLessThan(panels.indexOf(chatPanel));

    // 对话正文复用与主对话一致的 TeamConversationView（只读 / 单会话 / 紧凑）。
    await waitFor(() => {
      expect(within(memberPanel).getByTestId('conversation-mock')).toBeTruthy();
    });
    const memberConversation = within(memberPanel).getByTestId('conversation-mock');
    expect(memberConversation.getAttribute('data-session-id')).toBe('s-exec');
    expect(memberConversation.getAttribute('data-compact')).toBe('true');
    expect(memberConversation.getAttribute('data-readonly')).toBe('true');
    expect(memberConversation.getAttribute('data-solo')).toBe('true');
    expect(memberConversation.getAttribute('data-topbar-null')).toBe('true');
    expect(within(chatPanel).getByTestId('conversation-mock').getAttribute('data-session-id')).toBe(
      'reception-1',
    );

    // 主对话流式上报更新时，成员会话视图不随 3D 视图重渲染（仅面板头部轻量更新）。
    const memberRendersBefore = conversationMock.renderCounts['s-exec'] ?? 0;
    conversationMock.layers = [
      {
        sessionIds: ['s-exec'],
        layer: 'executor',
        displayName: '前端开发者',
        messages: [{ id: 'e1', role: 'assistant', content: '圆桌标签避让已完成' }],
      },
    ];
    act(() => {
      conversationMock.callback?.(conversationMock.layers);
    });
    await flushAnimationFrame();
    expect(within(memberPanel).queryByText('正在实时输出')).toBeNull();
    expect(conversationMock.renderCounts['s-exec']).toBe(memberRendersBefore);

    // 支持拖动调宽（分隔条）与折叠（保留选中并卸载会话视图）。
    expect(
      within(memberPanel).getByRole('separator', { name: '调整成员对话面板宽度' }),
    ).toBeTruthy();
    fireEvent.click(within(memberPanel).getByRole('button', { name: '收起成员对话详情' }));
    expect(screen.getByRole('complementary', { name: '成员对话详情（已收起）' })).toBeTruthy();
    expect(screen.getAllByTestId('conversation-mock')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '展开成员对话详情' }));
    await waitFor(() => {
      expect(screen.getAllByTestId('conversation-mock')).toHaveLength(2);
    });

    // 切换成员：旧成员会话视图卸载，新成员按自身 sessionId 挂载。
    fireEvent.click(within(rosterEl).getByRole('button', { name: /产品规划师/ }));
    const nextPanel = screen.getByRole('complementary', { name: '成员对话详情' });
    expect(within(nextPanel).getByText('拆解迭代目标')).toBeTruthy();
    expect(within(nextPanel).queryByText('正在实时输出')).toBeNull();
    await waitFor(() => {
      expect(
        within(nextPanel).getByTestId('conversation-mock').getAttribute('data-session-id'),
      ).toBe('s-pm1');
    });
    expect(screen.getAllByTestId('conversation-mock')).toHaveLength(2);

    // 关闭面板即取消选中并卸载成员会话视图（停止该会话的加载 / 轮询）。
    fireEvent.click(within(nextPanel).getByRole('button', { name: '关闭成员对话详情' }));
    expect(screen.queryByRole('complementary', { name: '成员对话详情' })).toBeNull();
    expect(screen.getAllByTestId('conversation-mock')).toHaveLength(1);
  });

  it('跨层级交互：handoff 状态跃迁触发部门标签脉冲动画，首次挂载不回放历史交接', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const buildData = () => ({
      ...EMPTY_VIEW_DATA,
      officeAgents: agents,
      topSummary: {
        title: '团队工作空间',
        memberCount: '2 成员',
        onlineCount: '2 在线',
        status: '运行中',
        description: '',
      },
    });
    // 挂载前已存在的历史交接：不触发动画
    useHandoffStore.setState({
      handoffs: new Map([
        [
          'h-old',
          {
            id: 'h-old',
            state: 'completed' as const,
            fromRoleLayer: 'pm1' as const,
            toRoleLayer: 'pm2' as const,
            updatedAt: 1,
          },
        ],
      ]),
    });
    const { container } = render(
      <TeamRuntimeReferenceDataProvider value={buildData()}>
        <OfficeThreeCanvas
          selectedAgentId=""
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
        />
      </TeamRuntimeReferenceDataProvider>,
    );
    const deptTag = (dept: string): HTMLElement | null =>
      container.querySelector(`.team-studio__dept-tag[data-department="${dept}"]`);
    expect(deptTag('pm2')?.classList.contains('is-pulse')).toBe(false);

    const oldEntry = {
      id: 'h-old',
      state: 'completed' as const,
      fromRoleLayer: 'pm1' as const,
      toRoleLayer: 'pm2' as const,
      updatedAt: 1,
    };
    // 新 handoff 进入 pending → 来源 / 目标部门标签脉冲
    act(() => {
      useHandoffStore.setState({
        handoffs: new Map<string, HandoffEntry>([
          ['h-old', oldEntry],
          [
            'h-new',
            {
              id: 'h-new',
              state: 'pending',
              fromRoleLayer: 'pm1',
              toRoleLayer: 'pm2',
              updatedAt: 2,
            },
          ],
        ]),
      });
    });
    expect(deptTag('pm1')?.classList.contains('is-pulse')).toBe(true);
    expect(deptTag('pm2')?.classList.contains('is-pulse')).toBe(true);
    expect(deptTag('executor')?.classList.contains('is-pulse')).toBe(false);

    // pending → running 属于同一轮活跃期：不重复触发（清除后不会再被加上）
    act(() => {
      deptTag('pm1')?.classList.remove('is-pulse');
      deptTag('pm2')?.classList.remove('is-pulse');
    });
    act(() => {
      useHandoffStore.setState({
        handoffs: new Map<string, HandoffEntry>([
          ['h-old', oldEntry],
          [
            'h-new',
            {
              id: 'h-new',
              state: 'running' as const,
              fromRoleLayer: 'pm1' as const,
              toRoleLayer: 'pm2' as const,
              updatedAt: 3,
            },
          ],
        ]),
      });
    });
    expect(deptTag('pm2')?.classList.contains('is-pulse')).toBe(false);

    // 完成 → 回传动画（toRoleLayer → fromRoleLayer），再次触发脉冲
    act(() => {
      useHandoffStore.setState({
        handoffs: new Map<string, HandoffEntry>([
          ['h-old', oldEntry],
          [
            'h-new',
            {
              id: 'h-new',
              state: 'completed' as const,
              fromRoleLayer: 'pm1' as const,
              toRoleLayer: 'pm2' as const,
              updatedAt: 4,
            },
          ],
        ]),
      });
    });
    expect(deptTag('pm2')?.classList.contains('is-pulse')).toBe(true);
  });

  it('office tab 与全屏视图共享同一份渲染参数', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    window.history.replaceState({}, '', '/?debug=1');
    const shared = createStudioSharedState();
    render(
      <TeamRuntimeReferenceDataProvider
        value={{
          ...EMPTY_VIEW_DATA,
          officeAgents: agents,
          topSummary: {
            title: '团队工作空间',
            memberCount: '2 成员',
            onlineCount: '2 在线',
            status: '运行中',
            description: '',
          },
        }}
      >
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
          studioState={shared}
        />
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle={null}
          onSelectAgent={vi.fn()}
          studioState={shared}
          fullscreen
        />
      </TeamRuntimeReferenceDataProvider>,
    );
    const sliders = screen.getAllByLabelText('曝光 Exposure') as HTMLInputElement[];
    expect(sliders).toHaveLength(2);
    expect(sliders[0]?.value).toBe('1');
    act(() => {
      (
        window as unknown as {
          TeamStudio?: { setParams(partial: { exposure: number }): unknown };
        }
      ).TeamStudio?.setParams({ exposure: 1.4 });
    });
    await waitFor(() => {
      expect(sliders[0]?.value).toBe('1.4');
      expect(sliders[1]?.value).toBe('1.4');
    });
    window.history.replaceState({}, '', '/');
  });

  it('团队名称可筛选活跃会话，点击后右侧独立展示会话实时渲染信息', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    useLayerStore.setState({
      nodes: new Map([
        [
          's-exec',
          {
            sessionId: 's-exec',
            roleLayer: 'executor' as const,
            parentSessionId: 'reception-1',
            state: 'running' as const,
            personaKey: 'executor:frontend',
            displayName: '前端开发者',
            title: '实现会话实时渲染',
            substate: 'implementing',
          },
        ],
        [
          's-pm1',
          {
            sessionId: 's-pm1',
            roleLayer: 'pm1' as const,
            parentSessionId: 'reception-1',
            state: 'pending' as const,
            personaKey: 'pm1:product-planning',
            displayName: '产品规划师',
            title: '拆解实时渲染需求',
            substate: 'drafting_plan',
          },
        ],
        [
          's-done',
          {
            sessionId: 's-done',
            roleLayer: 'reviewer' as const,
            parentSessionId: 'reception-1',
            state: 'completed' as const,
            personaKey: 'reviewer:code-review',
            displayName: '代码评审员',
            title: '复核渲染管线',
          },
        ],
      ]),
    });
    conversationMock.emit = true;
    conversationMock.layers = [
      {
        sessionIds: ['s-exec'],
        layer: 'executor',
        displayName: '前端开发者',
        messages: [{ id: 'm1', role: 'assistant', content: '已完成面板骨架' }],
        streamingMessage: {
          id: 'st1',
          role: 'assistant',
          content: '正在接入会话实时渲染信息',
        },
      },
      {
        sessionIds: ['s-pm1'],
        layer: 'pm1',
        displayName: '产品规划师',
        messages: [{ id: 'p1', role: 'assistant', content: '已拆解筛选器交互' }],
      },
      {
        sessionIds: ['s-done'],
        layer: 'reviewer',
        displayName: '代码评审员',
        messages: [{ id: 'r1', role: 'assistant', content: '评审通过' }],
        lifecycle: 'completed',
      },
    ];
    const buildData = () => ({
      ...EMPTY_VIEW_DATA,
      officeAgents: agents,
      topSummary: {
        title: '团队工作空间',
        memberCount: '3 成员',
        onlineCount: '2 在线',
        status: '运行中',
        description: '',
      },
    });
    render(
      <TeamRuntimeReferenceDataProvider value={buildData()}>
        <OfficeThreeCanvas
          selectedAgentId="agent-lead"
          runtimeStatus="running"
          selectedSessionTitle="共享会话 A"
          onSelectAgent={vi.fn()}
          receptionSessionId="reception-1"
        />
      </TeamRuntimeReferenceDataProvider>,
    );

    await flushAnimationFrame();
    // 主对话面板（右侧）保持独立存在。
    expect(screen.getByRole('complementary', { name: '3D 视图对话' })).toBeTruthy();

    // 点击团队名称 → 展开活跃会话筛选弹层：默认仅活跃，completed 不在列表。
    const pickerTrigger = screen.getByRole('button', { name: /共享会话 A，筛选活跃会话/ });
    fireEvent.click(pickerTrigger);
    const dialog = screen.getByRole('dialog', { name: '活跃会话筛选' });
    expect(within(dialog).getByText('活跃 2 / 共 3')).toBeTruthy();
    expect(within(dialog).getByText('前端开发者')).toBeTruthy();
    expect(within(dialog).getByText('产品规划师')).toBeTruthy();
    expect(within(dialog).queryByText('代码评审员')).toBeNull();

    // 关键词筛选。
    const search = within(dialog).getByRole('searchbox', { name: '筛选会话' });
    fireEvent.change(search, { target: { value: '规划' } });
    expect(within(dialog).getByText('产品规划师')).toBeTruthy();
    expect(within(dialog).queryByText('前端开发者')).toBeNull();
    fireEvent.change(search, { target: { value: '' } });
    // 切到「全部」可看到已完成会话。
    fireEvent.click(within(dialog).getByRole('button', { name: '全部' }));
    expect(within(dialog).getByText('代码评审员')).toBeTruthy();

    // 点击活跃会话 → 右侧打开独立「会话实时渲染」面板（不是主对话区域）。
    fireEvent.click(within(dialog).getByRole('button', { name: /前端开发者/ }));
    const livePanel = screen.getByRole('complementary', { name: '会话实时渲染' });
    expect(within(livePanel).getByText('前端开发者')).toBeTruthy();
    expect(within(livePanel).getByText('实现会话实时渲染')).toBeTruthy();
    expect(within(livePanel).getByText('正在实时输出')).toBeTruthy();
    expect(within(livePanel).getByText('正在接入会话实时渲染信息')).toBeTruthy();
    expect(within(livePanel).queryByTestId('conversation-mock')).toBeNull();
    // 主对话面板没有被替换。
    expect(screen.getByRole('complementary', { name: '3D 视图对话' })).toBeTruthy();

    // 流式内容更新后实时渲染面板同步刷新。
    conversationMock.layers = [
      {
        sessionIds: ['s-exec'],
        layer: 'executor',
        displayName: '前端开发者',
        messages: [
          { id: 'm1', role: 'assistant', content: '已完成面板骨架' },
          { id: 'm2', role: 'assistant', content: '实时渲染已接通' },
        ],
      },
    ];
    act(() => {
      conversationMock.callback?.(conversationMock.layers);
    });
    await flushAnimationFrame();
    expect(within(livePanel).getByText('实时渲染已接通')).toBeTruthy();
    expect(within(livePanel).queryByText('正在实时输出')).toBeNull();

    // 关闭实时渲染面板后主对话面板仍保持。
    fireEvent.click(within(livePanel).getByRole('button', { name: '关闭会话实时渲染' }));
    expect(screen.queryByRole('complementary', { name: '会话实时渲染' })).toBeNull();
    expect(screen.getByRole('complementary', { name: '3D 视图对话' })).toBeTruthy();
  });
});
