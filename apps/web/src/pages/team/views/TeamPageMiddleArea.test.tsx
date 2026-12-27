// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamMiddleAreaState } from '../hooks/use-team-middle-area.js';
import type { TeamPageMiddleAreaProps } from './TeamPageMiddleArea.js';
import { TeamPageMiddleArea } from './TeamPageMiddleArea.js';

const captured = vi.hoisted(() => ({
  conversationAreaProps: null as Record<string, unknown> | null,
  conversationViewProps: null as Record<string, unknown> | null,
}));

vi.mock('../runtime/shell/controls/ConversationArea.js', () => ({
  ConversationArea: (props: Record<string, unknown>) => {
    captured.conversationAreaProps = props;
    return <div data-testid="conversation-area" />;
  },
}));

vi.mock('../conversation/TeamConversationView.js', () => ({
  TeamConversationView: (props: Record<string, unknown>) => {
    captured.conversationViewProps = props;
    return <div data-testid="conversation-view" />;
  },
}));

vi.mock('../runtime/shell/controls/TeamWorkflowCanvasDock.js', () => ({
  TeamWorkflowCanvasDock: () => null,
}));

vi.mock('../runtime/shell/controls/TeamWorkflowCanvas.js', () => ({
  TeamWorkflowCanvas: () => null,
}));

vi.mock('../runtime/tabs/MiddleTabRouter.js', () => ({
  renderMiddleTabContent: () => null,
}));

vi.mock('../runtime/tabs/canvas/WorkflowCanvasTab.js', () => ({
  WorkflowCanvasTab: () => null,
}));

vi.mock('../conversation/ops/ClassicTeamConversationInlineCards.js', () => ({
  ClassicTeamConversationInlineCards: () => null,
}));

vi.mock('../conversation/ops/ClassicTeamConversationOpsChrome.js', () => ({
  ClassicTeamConversationOpsChrome: () => null,
}));

vi.mock('./TeamPageEditorOverlay.js', () => ({
  TeamPageEditorOverlay: () => null,
}));

vi.mock('./workbench/ClassicTeamLayerTodoSidePanel.js', () => ({
  ClassicTeamLayerTodoSidePanel: () => null,
}));

vi.mock('./team-page-v2-panels.js', () => ({
  IdleHint: () => null,
  TeamSharedConversationPanel: () => null,
}));

function baseMiddleArea(overrides: Partial<TeamMiddleAreaState> = {}): TeamMiddleAreaState {
  return {
    classicConversationChromeActive: false,
    classicConversationSurface: true,
    classicFailedHandoffs: [],
    classicLayerNodes: [],
    classicPendingClarifications: [],
    classicRunningHandoffs: [],
    conversationReceptionSessionId: 'root-session',
    failedTaskCount: 0,
    handleClassicFocusFail: vi.fn(),
    handleClassicFocusWorkbench: vi.fn(),
    handleRetryFailed: vi.fn(async () => undefined),
    isSelectedSharedSession: false,
    retryingFailed: false,
    setSuggestionDismissed: vi.fn(),
    showErrorDiagnostics: false,
    showSmartSuggestion: true,
    showWorkbenchSidePanel: false,
    suggestionContext: 'idle',
    ...overrides,
  };
}

function baseProps(overrides: Partial<TeamPageMiddleAreaProps> = {}): TeamPageMiddleAreaProps {
  return {
    accessToken: 'token-1',
    canActOnRuntimeFailures: false,
    canCreateWorkspace: false,
    canManageSelectedRuntimeTree: false,
    changeRevision: 0,
    changeScope: {} as never,
    data: { canManageSessionEntries: true, taskLanes: [] } as never,
    editorOverlay: { mode: 'single', open: false } as never,
    effectiveFocusMode: false,
    effectiveMode: 'idle',
    fileTreeWorkspacePath: '/repo/demo',
    focusedHandoffId: null,
    gatewayUrl: 'https://gw.test',
    handoffs: new Map(),
    inboundComposerEnabled: true,
    isClassicWorkbench: false,
    isMobile: false,
    middleArea: baseMiddleArea(),
    middleTab: 'conversation',
    studioState: {} as never,
    onCancelHandoff: vi.fn(),
    onClearFocusedHandoff: vi.fn(),
    onMiddleTabChange: vi.fn(),
    onOpenBlockingTarget: vi.fn(),
    onOpenFullscreen: vi.fn(),
    onOpenHandoffContext: vi.fn(),
    onOpenNewSessionModal: vi.fn(),
    onOpenNewWorkspaceModal: vi.fn(),
    onOpenSession: vi.fn(),
    onRetryConnection: vi.fn(),
    onSelectAgent: vi.fn(),
    onSelectLayerSession: vi.fn(),
    onSelectTeam: vi.fn(),
    onSubmitMessage: vi.fn(async () => undefined),
    onToggleFocusMode: vi.fn(),
    onWorkspaceChanged: vi.fn(),
    resolvedTeamWorkspaceId: 'workspace-1',
    scopedHandoffs: [],
    selectedAgentId: 'leader',
    selectedTeam: null,
    selectedTeamId: 'root-session',
    teamWorkspaceDisplayName: '演示工作区',
    topBar: null,
    workspaceSuggestions: [
      { label: '补充测试', text: '为 demo 补充 Vitest 单元测试' },
      { label: '完善文档', text: '阅读 README.md，整理快速上手步骤' },
    ],
    workspaceSuggestionsGrounded: true,
    ...overrides,
  };
}

function renderSlot(slot: unknown): void {
  render(<>{slot as ReactNode}</>);
}

beforeEach(() => {
  captured.conversationAreaProps = null;
  captured.conversationViewProps = null;
});

afterEach(() => {
  cleanup();
});

describe('TeamPageMiddleArea 智能引导位置', () => {
  it('接待层路径把引导气泡挂到 fixedAfterMessages（滚动区外、输入框上方）', () => {
    render(<TeamPageMiddleArea {...baseProps()} />);

    const areaProps = captured.conversationAreaProps;
    expect(areaProps).not.toBeNull();
    expect(areaProps?.['conversationAfterMessages']).toBeFalsy();

    cleanup();
    renderSlot(areaProps?.['conversationFixedAfterMessages']);
    expect(screen.getByRole('status').textContent).toContain('已按当前工作区推荐');
    expect(screen.getByRole('button', { name: '补充测试' })).toBeTruthy();
  });

  it('子会话路径同样把引导气泡挂到 fixedAfterMessages 而不是 afterMessages', () => {
    render(
      <TeamPageMiddleArea
        {...baseProps({
          selectedTeamId: 'child-session',
          middleArea: baseMiddleArea({ conversationReceptionSessionId: 'root-session' }),
        })}
      />,
    );

    const areaProps = captured.conversationAreaProps;
    expect(areaProps).not.toBeNull();
    expect(areaProps?.['messagesOverride']).toBeTruthy();

    cleanup();
    renderSlot(areaProps?.['messagesOverride']);
    const viewProps = captured.conversationViewProps;
    expect(viewProps).not.toBeNull();
    expect(viewProps?.['afterMessages']).toBeFalsy();

    cleanup();
    renderSlot(viewProps?.['fixedAfterMessages']);
    expect(screen.getByRole('status').textContent).toContain('已按当前工作区推荐');
    expect(screen.getByRole('button', { name: '补充测试' })).toBeTruthy();
  });
});
