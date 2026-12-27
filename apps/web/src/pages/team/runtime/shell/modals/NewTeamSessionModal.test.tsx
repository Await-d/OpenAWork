// @vitest-environment jsdom
import type { WorkflowTemplateRecord } from '@openAwork/web-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  TeamSessionCreationDraft,
  TeamSessionCreationStep,
} from '../../data/team-session-creation.types.js';

const creationDraft: TeamSessionCreationDraft = {
  title: '团队会话',
  source: { kind: 'blank' },
  requiredRoleBindings: {
    planner: 'agent-planner',
    researcher: 'agent-researcher',
    executor: 'agent-executor',
    reviewer: 'agent-reviewer',
  },
  optionalAgentIds: [] as string[],
  defaultProvider: null,
  memberSlots: [],
  workingDirectory: null,
  teamWorkspaceId: 'tw-1',
};

const applyTemplateMock = vi.fn();
const refreshTemplatesMock = vi.fn<() => Promise<WorkflowTemplateRecord[]>>(async () => []);

const creationState = {
  step: 'review' as TeamSessionCreationStep,
  currentStepIndex: 3,
  maxVisitedStepIndex: 3,
  canSubmit: true,
  canAdvance: true,
  draft: creationDraft,
  fillDefaultTitle: vi.fn(),
  prevStep: vi.fn(),
  nextStep: vi.fn(),
  setSource: vi.fn(),
  applyTemplate: applyTemplateMock,
  setTitle: vi.fn(),
  toggleOptionalAgent: vi.fn(),
  goToStep: vi.fn(() => true),
  reset: vi.fn(),
};

vi.mock('../../data/team-runtime-reference-data.js', () => ({
  useTeamRuntimeReferenceViewData: () => ({
    refreshTemplates: refreshTemplatesMock,
    templateLoading: false,
    templates: [
      {
        id: 'tpl-1',
        name: '研究模板',
        description: '默认研究团队模板',
        category: 'team-playbook',
        badges: [],
        nodes: [],
        edges: [],
        metadata: {
          teamTemplate: {
            defaultProvider: 'anthropic',
          },
        },
      },
    ],
  }),
}));

vi.mock('../../hooks/use-team-runtime-role-bindings.js', () => ({
  useTeamRuntimeRoleBindings: () => ({
    agents: [
      {
        id: 'agent-planner',
        label: 'Planner',
        enabled: true,
        canonicalRole: { coreRole: 'planner' },
      },
      {
        id: 'agent-researcher',
        label: 'Researcher',
        enabled: true,
        canonicalRole: { coreRole: 'researcher' },
      },
      {
        id: 'agent-executor',
        label: 'Executor',
        enabled: true,
        canonicalRole: { coreRole: 'executor' },
      },
      {
        id: 'agent-reviewer',
        label: 'Reviewer',
        enabled: true,
        canonicalRole: { coreRole: 'reviewer' },
      },
    ],
    error: null,
  }),
}));

vi.mock('../../hooks/use-team-session-creation.js', () => ({
  generateDefaultSessionTitle: () => '默认团队会话',
  useTeamSessionCreation: () => creationState,
}));

vi.mock('@openAwork/web-client', () => ({
  createWorkspaceClient: () => ({}),
}));

vi.mock('../../../../../stores/auth/auth.js', () => ({
  useAuthStore: () => ({
    accessToken: 'token-1',
    gatewayUrl: 'http://localhost:3000',
  }),
}));

import { NewTeamSessionModal } from './NewTeamSessionModal.js';
import {
  MODAL_RESPONSIVE_STYLES,
  MODAL_STYLE,
  OVERLAY_STYLE,
} from './new-team-session-modal-config.js';

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
  creationState.step = 'review';
  creationState.currentStepIndex = 3;
  creationState.maxVisitedStepIndex = 3;
  creationState.canSubmit = true;
  creationState.canAdvance = true;
  creationState.draft = { ...creationDraft, source: { kind: 'blank' } };
  creationState.goToStep.mockReset().mockReturnValue(true);
  creationState.setSource.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  applyTemplateMock.mockReset();
  refreshTemplatesMock.mockReset().mockResolvedValue([]);
});

describe('NewTeamSessionModal', () => {
  it('通过 body portal 渲染，避免被侧栏容器定位影响', () => {
    const host = document.createElement('section');
    document.body.appendChild(host);

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
      { container: host },
    );

    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('提交失败时会在弹窗内展示错误信息', async () => {
    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={async () => {
          throw new Error('创建团队会话失败：网络异常。');
        }}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('创建团队会话失败：网络异常。');
    });
  });

  it('提交返回 false 时保留弹窗并显示通用错误信息', async () => {
    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn(async () => false)}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        '创建团队会话失败，请检查工作区配置或稍后重试。',
      );
    });
  });

  it('传入 initialTemplateId 时会自动套用对应模板', async () => {
    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
        initialTemplateId="tpl-1"
      />,
    );

    await waitFor(() => {
      expect(applyTemplateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'tpl-1',
          name: '研究模板',
        }),
      );
    });
  });

  it('打开弹窗时会刷新团队模板，避免只使用缓存列表', async () => {
    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    await waitFor(() => {
      expect(refreshTemplatesMock).toHaveBeenCalledTimes(1);
    });
  });

  it('预选模板会优先套用刷新请求返回的最新模板数据', async () => {
    refreshTemplatesMock.mockResolvedValueOnce([
      {
        id: 'tpl-1',
        name: '最新研究模板',
        description: '刷新后的模板',
        category: 'team-playbook',
        nodes: [],
        edges: [],
        metadata: {
          teamTemplate: {
            defaultProvider: 'openai',
          },
        },
      },
    ]);

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
        initialTemplateId="tpl-1"
      />,
    );

    await waitFor(() => {
      expect(applyTemplateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'tpl-1',
          name: '最新研究模板',
        }),
      );
    });
  });

  it('左侧步骤条可点击跳转到已到达 / 可前进的步骤', () => {
    creationState.step = 'source';
    creationState.currentStepIndex = 0;
    creationState.maxVisitedStepIndex = 0;
    creationState.canSubmit = false;
    creationState.canAdvance = true;

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    const activeStep = screen.getByRole('button', { name: '步骤 1：选择来源' });
    expect(activeStep.getAttribute('aria-current')).toBe('step');
    fireEvent.click(activeStep);
    expect(creationState.goToStep).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '步骤 4：确认创建' }));
    expect(creationState.goToStep).toHaveBeenCalledWith('review');

    fireEvent.click(screen.getByRole('button', { name: '步骤 2：核心角色' }));
    expect(creationState.goToStep).toHaveBeenCalledWith('required-roles');
  });

  it('当前步骤不可前进时，未到达的步骤条按钮保持禁用', () => {
    creationState.step = 'source';
    creationState.currentStepIndex = 0;
    creationState.maxVisitedStepIndex = 0;
    creationState.canSubmit = false;
    creationState.canAdvance = false;

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    const nextStepButton = screen.getByRole('button', {
      name: '步骤 2：核心角色',
    }) as HTMLButtonElement;
    expect(nextStepButton.disabled).toBe(true);
  });

  it('有模板使用偏好时默认打开已保存模板页签，打开即见常用模板', async () => {
    creationState.step = 'source';
    creationState.currentStepIndex = 0;
    creationState.maxVisitedStepIndex = 0;
    creationState.canSubmit = false;
    window.localStorage.setItem(
      'team.templatePrefs.v1',
      JSON.stringify({
        favorites: [],
        recent: { 'tpl-1': 1000 },
        usage: { 'tpl-1': 3 },
      }),
    );

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    const templateTab = screen.getByRole('tab', { name: '已保存模板' });
    expect(templateTab.getAttribute('aria-selected')).toBe('true');
    await waitFor(() => {
      expect(screen.getByText('常用模板')).toBeTruthy();
      expect(screen.getByText('研究模板')).toBeTruthy();
    });
  });

  it('无模板偏好时默认打开空白会话页签', () => {
    creationState.step = 'source';
    creationState.currentStepIndex = 0;
    creationState.maxVisitedStepIndex = 0;
    creationState.canSubmit = false;

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    expect(screen.getByRole('tab', { name: '空白会话' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByText('空白团队')).toBeTruthy();
  });

  it('模板卡片「用此模板创建」会应用模板并直接跳到 review 步骤', async () => {
    creationState.step = 'source';
    creationState.currentStepIndex = 0;
    creationState.maxVisitedStepIndex = 0;
    creationState.canSubmit = false;

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '已保存模板' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '用此模板创建' })).toBeTruthy();
    });

    const card = document.querySelector('[data-template-id="tpl-1"]') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '用此模板创建' }));

    expect(applyTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tpl-1', name: '研究模板' }),
    );
    expect(creationState.goToStep).toHaveBeenCalledWith('review');
  });

  it('切回空白会话页签会调用 setSource({ kind: blank }) 以重置模板配置', () => {
    creationState.step = 'source';
    creationState.currentStepIndex = 0;
    creationState.maxVisitedStepIndex = 0;
    creationState.canSubmit = false;

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '空白会话' }));
    expect(creationState.setSource).toHaveBeenCalledWith({ kind: 'blank' });
  });

  it('模态框限制在视口内：遮罩可滚动、卡片有高度上限，窄屏收成单栏', () => {
    creationState.step = 'source';
    creationState.currentStepIndex = 0;
    creationState.maxVisitedStepIndex = 0;
    creationState.canSubmit = false;
    creationState.canAdvance = false;

    render(
      <NewTeamSessionModal
        onClose={vi.fn()}
        onSubmitDraft={vi.fn()}
        workspaceLabel="默认工作区"
        teamWorkspaceId="tw-1"
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('data-team-session-modal')).toBe('true');
    // jsdom 的 CSSStyleDeclaration 不解析 min()，样式值直接断言导出的样式常量。
    expect(MODAL_STYLE.width).toBe('min(760px, 100%)');
    expect(MODAL_STYLE.maxHeight).toBe('calc(100vh - 32px)');
    expect(OVERLAY_STYLE.overflowY).toBe('auto');
    // 窄屏断点：双栏收成单栏，步骤栏转为横向可滚动步骤条。
    expect(MODAL_RESPONSIVE_STYLES).toContain('@media (max-width: 640px)');
    expect(MODAL_RESPONSIVE_STYLES).toContain('grid-template-columns: minmax(0, 1fr) !important');
    expect(MODAL_RESPONSIVE_STYLES).toContain('overflow-x: auto !important');
    expect(dialog.querySelector('style')?.textContent).toContain('@media (max-width: 640px)');
    expect(dialog.querySelector('[data-team-session-stepper]')).toBeTruthy();
    expect(dialog.querySelectorAll('[data-team-session-step]').length).toBeGreaterThan(0);
  });
});
