// @vitest-environment jsdom
/**
 * TeamInitChecklist · 显示 / 批量执行 / 预览交互 smoke 测试
 *
 * 覆盖：
 *   1. 渲染步骤标题 + 进度计数 + 项目类型徽章
 *   2. proposed 步骤显示「执行 / 跳过」，done 步骤显示摘要 + 「查看预览」
 *   3. 点击「查看预览」展开预览内容（一级结构 chips）
 *   4. 「一键执行全部」只发一次批量请求，部分失败时汇总展示失败原因
 *   5. 已完成 / 已跳过 → 不渲染
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TeamInitState } from '@openAwork/shared';

vi.mock('../../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (s: { accessToken: string; gatewayUrl: string }) => unknown) =>
    selector({ accessToken: 'tok', gatewayUrl: 'http://localhost:3000' }),
}));

interface InitRunResultMock {
  ok: boolean;
  teamInit?: TeamInitState | null;
  results?: Array<{ stepKey: string; ok: boolean; reason?: string }>;
  errorMessage?: string;
}

const mocks = vi.hoisted(() => ({
  confirmSessionInitStep: vi.fn(async () => ({ ok: true, teamInit: null })),
  skipSessionInitStep: vi.fn(async () => ({ ok: true, teamInit: null })),
  skipSessionInit: vi.fn(async () => ({ ok: true, teamInit: null })),
  runSessionInit: vi.fn(async (..._args: unknown[]): Promise<InitRunResultMock> => ({
    ok: true,
    teamInit: null,
    results: [],
  })),
}));

vi.mock('@openAwork/web-client', () => ({
  createTeamClient: () => mocks,
}));

// MarkdownMessageContent 桩，避免拉入 remark/rehype 全链。
vi.mock('../../../../components/chat/markdown/markdown-message-content.js', () => ({
  default: ({ content }: { content: string }) => <div data-testid="md">{content}</div>,
}));

import { TeamInitChecklist } from './TeamInitChecklist.js';

function buildMetadata(teamInit: TeamInitState): Record<string, unknown> {
  return { teamInit };
}

const BASE_STATE: TeamInitState = {
  version: 1,
  phase: 'in_progress',
  projectKind: 'existing',
  detectedAt: '2026-05-31T00:00:00.000Z',
  steps: [
    {
      key: 'scan-shared-record',
      title: '读取工作区共享项目记录',
      description: '检查工作区与目录。',
      status: 'done',
      requiresConfirm: false,
      usesLlm: false,
      result: { isEmpty: false, matchedSignals: ['package.json'], topLevelEntryCount: 5 },
    },
    {
      key: 'read-project-level1',
      title: '了解项目一级结构',
      description: '读取顶层目录与文件。',
      status: 'done',
      requiresConfirm: true,
      usesLlm: false,
      result: {
        directories: ['src', 'docs'],
        files: ['package.json'],
        directoryCount: 2,
        fileCount: 1,
      },
    },
    {
      key: 'bind-tools-per-layer',
      title: '为各层绑定工具能力',
      description: '绑定 skill 与 MCP。',
      status: 'proposed',
      requiresConfirm: true,
      usesLlm: true,
    },
  ],
  bindings: { perLayer: {} },
};

const BATCH_STATE: TeamInitState = {
  ...BASE_STATE,
  steps: [
    ...BASE_STATE.steps,
    {
      key: 'scaffold-memory',
      title: '准备项目记忆骨架',
      description: '生成初始项目记忆骨架。',
      status: 'proposed',
      requiresConfirm: true,
      usesLlm: false,
    },
  ],
};

beforeEach(() => {
  vi.resetModules();
  mocks.confirmSessionInitStep.mockClear();
  mocks.skipSessionInitStep.mockClear();
  mocks.skipSessionInit.mockClear();
  mocks.runSessionInit.mockClear();
  mocks.runSessionInit.mockImplementation(async () => ({
    ok: true,
    teamInit: null,
    results: [],
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TeamInitChecklist', () => {
  it('渲染步骤标题、进度计数与项目类型徽章', () => {
    render(<TeamInitChecklist sessionId="s1" sessionMetadata={buildMetadata(BASE_STATE)} />);
    expect(screen.getByText('了解项目一级结构')).toBeTruthy();
    expect(screen.getByText('为各层绑定工具能力')).toBeTruthy();
    // 3 步全 actionable，2 done → 2/3
    expect(screen.getByText('2/3')).toBeTruthy();
    expect(screen.getByText('已有项目')).toBeTruthy();
  });

  it('proposed 步骤显示执行/跳过按钮', () => {
    render(<TeamInitChecklist sessionId="s1" sessionMetadata={buildMetadata(BASE_STATE)} />);
    expect(screen.getByText('执行')).toBeTruthy();
    expect(screen.getByText('跳过')).toBeTruthy();
  });

  it('done 步骤可展开预览，展示一级结构 chips', () => {
    render(<TeamInitChecklist sessionId="s1" sessionMetadata={buildMetadata(BASE_STATE)} />);
    const previewButtons = screen.getAllByText('查看预览');
    expect(previewButtons.length).toBeGreaterThan(0);
    fireEvent.click(previewButtons[0]!);
    // 展开后出现「收起预览」
    expect(screen.getByText('收起预览')).toBeTruthy();
  });

  it('一键执行全部只发一次批量请求，不再逐步骤 confirm', async () => {
    mocks.runSessionInit.mockImplementationOnce(async () => ({
      ok: true,
      teamInit: {
        ...BATCH_STATE,
        phase: 'completed',
        steps: BATCH_STATE.steps.map((step) => ({
          ...step,
          status: step.status === 'not_applicable' ? step.status : 'done',
        })),
      },
      results: [
        { stepKey: 'bind-tools-per-layer', ok: true },
        { stepKey: 'scaffold-memory', ok: true },
      ],
    }));

    render(<TeamInitChecklist sessionId="s1" sessionMetadata={buildMetadata(BATCH_STATE)} />);
    fireEvent.click(screen.getByText('一键执行全部'));

    await waitFor(() => {
      expect(mocks.runSessionInit).toHaveBeenCalledTimes(1);
    });
    expect(mocks.runSessionInit).toHaveBeenCalledWith('tok', 's1', [
      'bind-tools-per-layer',
      'scaffold-memory',
    ]);
    expect(mocks.confirmSessionInitStep).not.toHaveBeenCalled();
  });

  it('批量执行部分失败时汇总展示失败步骤与原因', async () => {
    mocks.runSessionInit.mockImplementationOnce(async () => ({
      ok: true,
      teamInit: {
        ...BATCH_STATE,
        phase: 'in_progress',
        steps: BATCH_STATE.steps.map((step) => {
          if (step.key === 'bind-tools-per-layer') {
            return { ...step, status: 'failed', error: '无可用工具' };
          }
          if (step.key === 'scaffold-memory') {
            return { ...step, status: 'done' };
          }
          return step;
        }),
      },
      results: [
        { stepKey: 'bind-tools-per-layer', ok: false, reason: '无可用工具' },
        { stepKey: 'scaffold-memory', ok: true },
      ],
    }));

    render(<TeamInitChecklist sessionId="s1" sessionMetadata={buildMetadata(BATCH_STATE)} />);
    fireEvent.click(screen.getByText('一键执行全部'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('以下初始化步骤执行失败');
    expect(alert.textContent).toContain('为各层绑定工具能力');
    expect(alert.textContent).toContain('无可用工具');
  });

  it('phase=skipped 时不渲染', () => {
    const { container } = render(
      <TeamInitChecklist
        sessionId="s1"
        sessionMetadata={buildMetadata({ ...BASE_STATE, phase: 'skipped' })}
      />,
    );
    expect(container.querySelector('[aria-label="团队初始化清单"]')).toBeNull();
  });

  it('空项目延迟初始化完成态不渲染待办清单', () => {
    const { container } = render(
      <TeamInitChecklist
        sessionId="s-empty"
        sessionMetadata={buildMetadata({
          ...BASE_STATE,
          phase: 'completed',
          projectKind: 'empty',
          steps: [
            {
              key: 'scan-shared-record',
              title: '读取工作区共享项目记录',
              description: '检查工作区与目录。',
              status: 'done',
              requiresConfirm: false,
              usesLlm: false,
              result: { isEmpty: true, topLevelEntryCount: 0 },
            },
            {
              key: 'bind-tools-per-layer',
              title: '为各层绑定工具能力',
              description: '空项目尚无明确目标，先不做工具绑定。',
              status: 'not_applicable',
              requiresConfirm: false,
              usesLlm: false,
            },
          ],
        })}
      />,
    );
    expect(container.querySelector('[aria-label="团队初始化清单"]')).toBeNull();
  });

  it('init-git-repo 完成态展示仓库摘要与预览信息', () => {
    const state: TeamInitState = {
      ...BASE_STATE,
      phase: 'in_progress',
      steps: [
        {
          key: 'init-git-repo',
          title: '初始化 Git 仓库',
          description: '为工作目录初始化 Git 仓库。',
          status: 'done',
          requiresConfirm: true,
          usesLlm: false,
          result: {
            initialized: true,
            alreadyRepo: false,
            repoRoot: '/tmp/demo',
            branch: 'main',
            initialCommit: 'abc1234',
            gitignoreCreated: true,
          },
        },
      ],
    };
    render(<TeamInitChecklist sessionId="s1" sessionMetadata={buildMetadata(state)} />);
    expect(screen.getByText(/已初始化 Git 仓库/)).toBeTruthy();
    expect(screen.getByText(/分支 main/)).toBeTruthy();
    fireEvent.click(screen.getByText('查看预览'));
    expect(screen.getByText('/tmp/demo')).toBeTruthy();
    expect(screen.getByText('abc1234')).toBeTruthy();
    expect(screen.getByText(/已生成默认 \.gitignore/)).toBeTruthy();
  });
});
