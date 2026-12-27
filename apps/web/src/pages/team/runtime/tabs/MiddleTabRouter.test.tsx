// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamPageOfficeScene } from '../../views/TeamPageOfficeScene.js';
import { renderMiddleTabContent, type MiddleTabRenderArgs } from './MiddleTabRouter.js';
import routerSource from './MiddleTabRouter.tsx?raw';
import sceneSource from '../../views/TeamPageOfficeScene.tsx?raw';

const childState = vi.hoisted(() => ({
  health: null as null | {
    selectedSessionId?: string | null;
    selectedSessionTitle?: string | null;
  },
  usage: null as null | {
    initialMode?: 'usage' | 'tools';
    selectedSessionId?: string | null;
    selectedSessionTitle?: string | null;
  },
  timing: null as null | {
    selectedSessionId?: string | null;
    selectedSessionTitle?: string | null;
  },
  audit: null as null | { selectedSessionId?: string | null; selectedSessionTitle?: string | null },
  graph: null as null | { selectedSessionId?: string | null },
  init: null as null | { sessionId?: string | null },
  sharedGraph: 0,
  sharedInit: 0,
  artifacts: null as null | { selectedTeamId: string },
  review: null as null | { selectedTeamId: string },
  reviewQueue: 0,
  sharedFlow: 0,
  sharedLayered: 0,
  flow: null as null | { selectedTeam?: { id: string; title: string } | null },
  layered: null as null | { selectedTeam?: { id: string; title: string } | null },
  messages: null as null | { selectedTeam?: { id: string; title: string } | null },
  fileChanges: null as null | {
    gatewayUrl: string | null;
    token: string | null;
    scope: unknown;
    revision: number;
  },
  sourceControl: null as null | {
    gatewayUrl: string | null;
    token: string | null;
    scope: unknown;
  },
  placeholderTitles: [] as string[],
}));

vi.mock('./overview/HealthView.js', () => ({
  HealthView: (props: {
    selectedSessionId?: string | null;
    selectedSessionTitle?: string | null;
  }) => {
    childState.health = props;
    return <div data-testid="health-view" />;
  },
}));

vi.mock('./metrics/UsageView.js', () => ({
  UsageView: (props: {
    initialMode?: 'usage' | 'tools';
    selectedSessionId?: string | null;
    selectedSessionTitle?: string | null;
  }) => {
    childState.usage = props;
    return <div data-testid="usage-view" />;
  },
}));

vi.mock('./metrics/TimingView.js', () => ({
  TimingView: (props: {
    selectedSessionId?: string | null;
    selectedSessionTitle?: string | null;
  }) => {
    childState.timing = props;
    return <div data-testid="timing-view" />;
  },
}));

vi.mock('./governance/AuditView.js', () => ({
  AuditView: (props: {
    selectedSessionId?: string | null;
    selectedSessionTitle?: string | null;
  }) => {
    childState.audit = props;
    return <div data-testid="audit-view" />;
  },
}));

vi.mock('./overview/WorkspaceKnowledgeGraphView.js', () => ({
  WorkspaceKnowledgeGraphView: (props: { selectedSessionId?: string | null }) => {
    childState.graph = props;
    return <div data-testid="graph-view" />;
  },
}));

vi.mock('./overview/SharedSessionGraphView.js', () => ({
  SharedSessionGraphView: () => {
    childState.sharedGraph += 1;
    return <div data-testid="shared-graph-view" />;
  },
}));

vi.mock('./overview/TeamInitSummaryPanel.js', () => ({
  TeamInitSummaryPanel: (props: { sessionId?: string | null }) => {
    childState.init = props;
    return <div data-testid="init-view" />;
  },
}));

vi.mock('./overview/SharedSessionInitView.js', () => ({
  SharedSessionInitView: () => {
    childState.sharedInit += 1;
    return <div data-testid="shared-init-view" />;
  },
}));

vi.mock('./tasks/TeamArtifactSection.js', () => ({
  TeamArtifactSection: (props: { selectedTeamId: string }) => {
    childState.artifacts = props;
    return <div data-testid="artifact-view" />;
  },
}));

vi.mock('./tasks/ReviewMergedTab.js', () => ({
  ReviewMergedTab: (props: { selectedTeamId: string }) => {
    childState.review = props;
    return <div data-testid="review-view" />;
  },
}));

vi.mock('./tasks/ReviewTab.js', () => ({
  ReviewTab: () => {
    childState.reviewQueue += 1;
    return <div data-testid="review-queue-view" />;
  },
}));

vi.mock('./office/OfficeThreeCanvas.js', () => ({
  OfficeThreeCanvas: () => <div data-testid="office-view" />,
}));
vi.mock('./conversation/shared-session-flow-view.js', () => ({
  SharedSessionFlowView: () => {
    childState.sharedFlow += 1;
    return <div data-testid="shared-flow-view" />;
  },
}));
vi.mock('./conversation/shared-session-layered-view.js', () => ({
  SharedSessionLayeredView: () => {
    childState.sharedLayered += 1;
    return <div data-testid="shared-layered-view" />;
  },
}));
vi.mock('./overview/OverviewTab.js', () => ({
  OverviewTab: () => <div data-testid="overview-view" />,
}));
vi.mock('./conversation/MessagesMergedTab.js', () => ({
  MessagesMergedTab: (props: { selectedTeam?: { id: string; title: string } | null }) => {
    childState.messages = props;
    return <div data-testid="messages-view" />;
  },
}));
vi.mock('./governance/team-runtime-settings-panel.js', () => ({
  TeamRuntimeSettingsPanel: () => <div data-testid="settings-view" />,
}));
vi.mock('./TabPlaceholder.js', () => ({
  TabPlaceholder: ({ title }: { title: string }) => {
    childState.placeholderTitles.push(title);
    return <div data-testid="placeholder-view">{title}</div>;
  },
}));
vi.mock('./TabContainer.js', () => ({
  TabContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="tab-container">{children}</div>
  ),
}));
vi.mock('./conversation/LayeredConversationView.js', () => ({
  LayeredConversationView: (props: { selectedTeam?: { id: string; title: string } | null }) => {
    childState.layered = props;
    return <div data-testid="layered-view" />;
  },
}));
vi.mock('./conversation/LayerFlowView.js', () => ({
  LayerFlowView: (props: { selectedTeam?: { id: string; title: string } | null }) => {
    childState.flow = props;
    return <div data-testid="flow-view" />;
  },
}));
vi.mock('./governance/SharesView.js', () => ({
  SharesView: () => <div data-testid="shares-view" />,
}));
vi.mock('./governance/TemplatesTab.js', () => ({
  TemplatesTab: () => <div data-testid="templates-view" />,
}));
vi.mock('./files/TeamFileChangesTab.js', () => ({
  TeamFileChangesTab: (props: {
    gatewayUrl: string | null;
    token: string | null;
    scope: unknown;
    revision: number;
  }) => {
    childState.fileChanges = props;
    return <div data-testid="file-changes-view" />;
  },
}));
vi.mock('./files/TeamSourceControlTab.js', () => ({
  TeamSourceControlTab: (props: {
    gatewayUrl: string | null;
    token: string | null;
    scope: unknown;
  }) => {
    childState.sourceControl = props;
    return <div data-testid="source-control-view" />;
  },
}));

beforeEach(() => {
  cleanup();
  childState.health = null;
  childState.usage = null;
  childState.timing = null;
  childState.audit = null;
  childState.graph = null;
  childState.init = null;
  childState.sharedGraph = 0;
  childState.sharedInit = 0;
  childState.sharedFlow = 0;
  childState.sharedLayered = 0;
  childState.flow = null;
  childState.layered = null;
  childState.messages = null;
  childState.artifacts = null;
  childState.review = null;
  childState.reviewQueue = 0;
  childState.fileChanges = null;
  childState.sourceControl = null;
  childState.placeholderTitles = [];
});

afterEach(() => {
  cleanup();
});

function buildArgs(overrides: Partial<MiddleTabRenderArgs> = {}): MiddleTabRenderArgs {
  return {
    middleTab: 'health',
    selectedAgentId: 'agent-1',
    selectedTeamId: 'shared-1',
    selectedTeam: {
      id: 'shared-1',
      isSharedSession: true,
      status: 'running',
      subtitle: '共享运行',
      title: '共享会话 A',
    },
    studioState: {} as MiddleTabRenderArgs['studioState'],
    onSelectTeam: vi.fn(),
    onSelectAgent: vi.fn(),
    onOpenFullscreen: vi.fn(),
    onOpenClarifications: vi.fn(),
    onOpenHandoffContext: vi.fn(),
    onOpenBlockingTarget: vi.fn(),
    onClearFocusedHandoff: vi.fn(),
    onSelectLayerSession: vi.fn(),
    onCancelHandoff: vi.fn(),
    handoffs: new Map(),
    gatewayUrl: 'https://gateway.test',
    accessToken: 'token-test',
    activeWorkspaceName: '团队工作区',
    teamWorkspaceId: 'workspace-1',
    changeScope: {
      sessionId: 'shared-1',
      workspacePath: '/repo/shared',
      access: { kind: 'owner' },
    },
    changeRevision: 0,
    ...overrides,
  };
}

describe('renderMiddleTabContent', () => {
  it('选中共享会话时，health / usage / timing / tools 会走共享链路', () => {
    render(renderMiddleTabContent(buildArgs({ middleTab: 'health' })));
    expect(screen.getByTestId('health-view')).toBeTruthy();
    expect(childState.health).toMatchObject({
      selectedSessionId: 'shared-1',
      selectedSessionTitle: '共享会话 A',
    });

    cleanup();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'usage' })));
    expect(screen.getByTestId('usage-view')).toBeTruthy();
    expect(childState.usage).toMatchObject({
      selectedSessionId: 'shared-1',
      selectedSessionTitle: '共享会话 A',
    });

    cleanup();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'timing' })));
    expect(screen.getByTestId('timing-view')).toBeTruthy();
    expect(childState.timing).toMatchObject({
      selectedSessionId: 'shared-1',
      selectedSessionTitle: '共享会话 A',
    });

    cleanup();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'tools' })));
    expect(screen.getByTestId('usage-view')).toBeTruthy();
    expect(childState.usage).toMatchObject({
      initialMode: 'tools',
      selectedSessionId: 'shared-1',
      selectedSessionTitle: '共享会话 A',
    });

    cleanup();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'audit' })));
    expect(screen.getByTestId('audit-view')).toBeTruthy();
    expect(childState.audit).toMatchObject({
      selectedSessionId: 'shared-1',
      selectedSessionTitle: '共享会话 A',
    });
  });

  it('选中共享会话时，图谱 / 初始化仍不会误用共享 sessionId 作为 runtime 根，任务产物和评审会走共享链路', () => {
    render(renderMiddleTabContent(buildArgs({ middleTab: 'graph' })));
    expect(screen.getByTestId('shared-graph-view')).toBeTruthy();
    expect(childState.graph).toBeNull();
    expect(childState.sharedGraph).toBe(1);

    cleanup();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'init' })));
    expect(screen.getByTestId('shared-init-view')).toBeTruthy();
    expect(childState.init).toBeNull();
    expect(childState.sharedInit).toBe(1);

    cleanup();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'artifacts' })));
    expect(screen.getByTestId('artifact-view')).toBeTruthy();
    expect(childState.artifacts).toMatchObject({ selectedTeamId: 'shared-1' });

    cleanup();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'review' })));
    expect(screen.getByTestId('review-queue-view')).toBeTruthy();
    expect(childState.reviewQueue).toBe(1);
    expect(childState.review).toBeNull();
  });

  it('选中共享会话时，flow / layered 会走共享专属视图，而不是本地 runtime 层级对话', () => {
    render(renderMiddleTabContent(buildArgs({ middleTab: 'flow' })));
    expect(screen.getByTestId('shared-flow-view')).toBeTruthy();
    expect(childState.sharedFlow).toBe(1);
    expect(childState.flow).toBeNull();

    cleanup();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'layered' })));
    expect(screen.getByTestId('shared-layered-view')).toBeTruthy();
    expect(childState.sharedLayered).toBe(1);
    expect(childState.layered).toBeNull();
  });

  it('普通会话的 flow / layered / messages 会收到当前 selectedTeam，确保切换会话后按会话树收缩', () => {
    const selectedTeam = {
      id: 'session-runtime-1',
      status: 'running' as const,
      subtitle: 'PM1 · 运行中',
      title: '运行会话 1',
    };

    render(
      renderMiddleTabContent(
        buildArgs({
          middleTab: 'flow',
          selectedTeamId: selectedTeam.id,
          selectedTeam,
        }),
      ),
    );
    expect(screen.getByTestId('flow-view')).toBeTruthy();
    expect(childState.flow?.selectedTeam).toMatchObject({
      id: 'session-runtime-1',
      title: '运行会话 1',
    });
    expect(childState.sharedFlow).toBe(0);

    cleanup();
    render(
      renderMiddleTabContent(
        buildArgs({
          middleTab: 'layered',
          selectedTeamId: selectedTeam.id,
          selectedTeam,
        }),
      ),
    );
    expect(screen.getByTestId('layered-view')).toBeTruthy();
    expect(childState.layered?.selectedTeam).toMatchObject({
      id: 'session-runtime-1',
      title: '运行会话 1',
    });
    expect(childState.sharedLayered).toBe(0);

    cleanup();
    render(
      renderMiddleTabContent(
        buildArgs({
          middleTab: 'messages',
          selectedTeamId: selectedTeam.id,
          selectedTeam,
        }),
      ),
    );
    expect(screen.getByTestId('messages-view')).toBeTruthy();
    expect(childState.messages?.selectedTeam).toMatchObject({
      id: 'session-runtime-1',
      title: '运行会话 1',
    });
  });

  it('文件主 tab 的 file-changes / source-control 叶子 key 渲染对应 tab 并透传 scope 与刷新信号', () => {
    const changeScope = {
      sessionId: 'shared-1',
      workspacePath: '/repo/shared',
      access: { kind: 'shared', permission: 'comment' },
    } as const;

    render(
      renderMiddleTabContent(
        buildArgs({ middleTab: 'file-changes', changeScope, changeRevision: 7 }),
      ),
    );
    expect(screen.getByTestId('file-changes-view')).toBeTruthy();
    expect(childState.fileChanges).toMatchObject({
      gatewayUrl: 'https://gateway.test',
      token: 'token-test',
      revision: 7,
    });
    expect(childState.fileChanges?.scope).toEqual(changeScope);
    expect(childState.sourceControl).toBeNull();

    cleanup();
    childState.fileChanges = null;
    render(
      renderMiddleTabContent(
        buildArgs({ middleTab: 'source-control', changeScope, changeRevision: 7 }),
      ),
    );
    expect(screen.getByTestId('source-control-view')).toBeTruthy();
    expect(childState.sourceControl).toMatchObject({
      gatewayUrl: 'https://gateway.test',
      token: 'token-test',
    });
    expect(childState.sourceControl?.scope).toEqual(changeScope);
    expect(childState.fileChanges).toBeNull();
  });
});

/**
 * 全屏入口按钮交互态与间距守卫（台账 TB-024）。
 *
 * 两处「全屏 3D 办公」入口（office tab 的全屏按钮 / 全屏场景的 ESC 关闭按钮）
 * 原先都把 `background` 写在内联 style 里 —— 内联优先级高于 CSS，直接压掉
 * `.team-v2-control` 的 hover / active / focus-visible 规则；padding 也落在
 * 4/8/12/16/20/24/32/48 标尺之外（`6px 10px` / `6px 14px`）。
 *
 * 三道断言：
 *  ① 渲染态：两按钮走 `team-v2-control team-v2-control--surface`、padding `8px 12px`、
 *     无内联 background，点击回调仍透传；
 *  ② `?raw` 源文件：button 块内不再出现 background / 标尺外 padding，且确实挂了共享类；
 *  ③ 共享 CSS 契约：`team-runtime.css` 仍保留 `.team-v2-control` 的 hover / active /
 *     focus-visible 规则 —— 类名在但规则被删时这条会报红。
 *
 * 伪类 / 布局的真实求值属浏览器能力，由当日方案里的 Chromium 验收覆盖。
 */
describe('TB-024 · 全屏入口按钮交互态与间距', () => {
  it('office tab 全屏按钮走 team-v2-control 类而非内联 background，padding 落标尺，点击透传', () => {
    const onOpenFullscreen = vi.fn();
    render(renderMiddleTabContent(buildArgs({ middleTab: 'office', onOpenFullscreen })));

    const button = screen.getByRole('button', { name: '全屏 3D 办公场景' });
    expect(button.className).toBe('team-v2-control team-v2-control--surface');
    expect(button.parentElement?.className).toContain('team-office-tab');
    expect(button.style.background).toBe('');
    expect(button.style.padding).toBe('8px 12px');
    expect(button.getAttribute('type')).toBe('button');

    fireEvent.click(button);
    expect(onOpenFullscreen).toHaveBeenCalledTimes(1);
  });

  it('全屏场景 ESC 关闭按钮走 team-v2-control 类而非内联 background，padding 落标尺，点击透传', () => {
    const onExitFullscreen = vi.fn();
    render(
      <TeamPageOfficeScene
        studioState={{} as MiddleTabRenderArgs['studioState']}
        selectedAgentId="agent-1"
        runtimeStatus="running"
        selectedSessionTitle="共享会话 A"
        onSelectAgent={vi.fn()}
        onExitFullscreen={onExitFullscreen}
      />,
    );

    const button = screen.getByRole('button', { name: '关闭全屏' });
    expect(button.className).toBe('team-v2-control team-v2-control--surface');
    expect(button.style.background).toBe('');
    expect(button.style.padding).toBe('8px 12px');
    expect(button.getAttribute('type')).toBe('button');

    fireEvent.click(button);
    expect(onExitFullscreen).toHaveBeenCalledTimes(1);
  });

  it('源文件守卫：两按钮均走共享交互类、无内联 background 与标尺外 padding；CSS 规则仍在', () => {
    const buttonBlockPattern = /<button[\s\S]*?<\/button>/;
    for (const source of [routerSource, sceneSource]) {
      const buttonBlock = buttonBlockPattern.exec(source)?.[0] ?? '';
      expect(buttonBlock).toContain('className="team-v2-control team-v2-control--surface"');
      expect(buttonBlock).toContain("padding: '8px 12px'");
      expect(buttonBlock).not.toMatch(/background\s*:/);
      expect(source).not.toMatch(/6px (10|14)px/);
    }

    const teamRuntimeCss = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../styles/team-runtime.css'),
      'utf8',
    );
    expect(teamRuntimeCss).toContain('.team-v2-control--surface {');
    expect(teamRuntimeCss).toContain('.team-v2-control:hover:not(:disabled)');
    expect(teamRuntimeCss).toContain('.team-v2-control:active:not(:disabled)');
    expect(teamRuntimeCss).toContain('.team-v2-control:focus-visible');
  });
});
