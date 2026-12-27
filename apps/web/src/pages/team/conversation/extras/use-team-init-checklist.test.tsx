// @vitest-environment jsdom
/**
 * use-team-init-checklist · 批量执行 / 失败汇总 / 单步兼容测试
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import type { TeamInitState } from '@openAwork/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (s: { accessToken: string; gatewayUrl: string }) => unknown) =>
    selector({ accessToken: 'tok', gatewayUrl: 'http://localhost:3000' }),
}));

interface InitActionResultMock {
  errorMessage?: string;
  ok: boolean;
  status?: number;
  teamInit?: TeamInitState | null;
  results?: Array<{ stepKey: string; ok: boolean; reason?: string }>;
}

const mocks = vi.hoisted(() => ({
  confirmSessionInitStep: vi.fn(async (..._args: unknown[]): Promise<InitActionResultMock> => ({
    ok: true,
    teamInit: null,
  })),
  skipSessionInitStep: vi.fn(async (..._args: unknown[]): Promise<InitActionResultMock> => ({
    ok: true,
    teamInit: null,
  })),
  skipSessionInit: vi.fn(async (..._args: unknown[]): Promise<InitActionResultMock> => ({
    ok: true,
    teamInit: null,
  })),
  runSessionInit: vi.fn(async (..._args: unknown[]): Promise<InitActionResultMock> => ({
    ok: true,
    teamInit: null,
    results: [],
  })),
}));

vi.mock('@openAwork/web-client', () => ({
  createTeamClient: () => mocks,
}));

import { useTeamInitChecklist } from './use-team-init-checklist.js';

const PROPOSED_STATE: TeamInitState = {
  version: 1,
  phase: 'proposed',
  projectKind: 'existing',
  detectedAt: '2026-05-31T00:00:00.000Z',
  steps: [
    {
      key: 'read-project-level1',
      title: '了解项目一级结构',
      description: '读取顶层目录与文件。',
      status: 'done',
      requiresConfirm: true,
      usesLlm: false,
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

const READ_ONLY_PROPOSED_STATE: TeamInitState = {
  ...PROPOSED_STATE,
  steps: [
    {
      key: 'read-project-level1',
      title: '了解项目一级结构',
      description: '读取顶层目录与文件。',
      status: 'proposed',
      requiresConfirm: true,
      usesLlm: false,
    },
    {
      key: 'extract-project-memory',
      title: '提取项目记忆',
      description: '提炼项目记忆要点。',
      status: 'proposed',
      requiresConfirm: true,
      usesLlm: true,
    },
    {
      key: 'understand-architecture',
      title: '理解项目架构',
      description: '生成架构摘要。',
      status: 'proposed',
      requiresConfirm: true,
      usesLlm: true,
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
};

const COMPLETED_STATE: TeamInitState = {
  ...PROPOSED_STATE,
  phase: 'completed',
  steps: PROPOSED_STATE.steps.map((step) => ({ ...step, status: 'done' })),
};

const PARTIAL_FAILED_STATE: TeamInitState = {
  ...PROPOSED_STATE,
  phase: 'in_progress',
  steps: PROPOSED_STATE.steps.map((step) =>
    step.key === 'bind-tools-per-layer'
      ? { ...step, status: 'failed', error: '无可用工具' }
      : { ...step, status: 'done' },
  ),
};

beforeEach(() => {
  mocks.confirmSessionInitStep.mockReset();
  mocks.confirmSessionInitStep.mockImplementation(async () => ({ ok: true, teamInit: null }));
  mocks.skipSessionInitStep.mockReset();
  mocks.skipSessionInitStep.mockImplementation(async () => ({ ok: true, teamInit: null }));
  mocks.skipSessionInit.mockReset();
  mocks.skipSessionInit.mockImplementation(async () => ({ ok: true, teamInit: null }));
  mocks.runSessionInit.mockReset();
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

describe('useTeamInitChecklist', () => {
  it('confirmAllPending 只发一次批量请求，批量期间 pendingStepKey 为 all', async () => {
    let resolveRun!: (value: InitActionResultMock) => void;
    const runPromise = new Promise<InitActionResultMock>((resolve) => {
      resolveRun = resolve;
    });
    mocks.runSessionInit.mockImplementationOnce(() => runPromise);

    const { result } = renderHook(() =>
      useTeamInitChecklist({ sessionId: 's1', sessionMetadata: { teamInit: PROPOSED_STATE } }),
    );

    let pendingPromise!: Promise<void>;
    act(() => {
      pendingPromise = result.current.confirmAllPending();
    });
    expect(result.current.pendingStepKey).toBe('all');
    expect(result.current.runningStepKeys).toEqual(['bind-tools-per-layer']);

    await act(async () => {
      resolveRun({
        ok: true,
        teamInit: COMPLETED_STATE,
        results: [{ stepKey: 'bind-tools-per-layer', ok: true }],
      });
      await pendingPromise;
    });

    expect(mocks.runSessionInit).toHaveBeenCalledTimes(1);
    expect(mocks.runSessionInit).toHaveBeenCalledWith('tok', 's1', ['bind-tools-per-layer']);
    expect(mocks.confirmSessionInitStep).not.toHaveBeenCalled();
    expect(result.current.pendingStepKey).toBeNull();
    expect(result.current.runningStepKeys).toEqual([]);
    expect(result.current.teamInit).toEqual(COMPLETED_STATE);
    expect(result.current.error).toBeNull();
    expect(result.current.finished).toBe(true);
  });

  it('批量执行部分失败时按 results 汇总失败原因并更新 teamInit', async () => {
    mocks.runSessionInit.mockImplementationOnce(async () => ({
      ok: true,
      teamInit: PARTIAL_FAILED_STATE,
      results: [{ stepKey: 'bind-tools-per-layer', ok: false, reason: '无可用工具' }],
    }));

    const { result } = renderHook(() =>
      useTeamInitChecklist({ sessionId: 's1', sessionMetadata: { teamInit: PROPOSED_STATE } }),
    );

    await act(async () => {
      await result.current.confirmAllPending();
    });

    expect(result.current.teamInit).toEqual(PARTIAL_FAILED_STATE);
    expect(result.current.pendingStepKey).toBeNull();
    expect(result.current.error).toContain('以下初始化步骤执行失败');
    expect(result.current.error).toContain('为各层绑定工具能力');
    expect(result.current.error).toContain('无可用工具');
  });

  it('批量请求整体失败（如 404）时展示后端错误文案', async () => {
    mocks.runSessionInit.mockImplementationOnce(async () => ({
      ok: false,
      status: 404,
      errorMessage: '初始化清单不存在或已失效。',
      teamInit: null,
    }));

    const { result } = renderHook(() =>
      useTeamInitChecklist({ sessionId: 's1', sessionMetadata: { teamInit: PROPOSED_STATE } }),
    );

    await act(async () => {
      await result.current.confirmAllPending();
    });

    expect(result.current.pendingStepKey).toBeNull();
    expect(result.current.error).toBe('初始化清单不存在或已失效。');
    expect(result.current.teamInit).toEqual(PROPOSED_STATE);
  });

  it('单步 confirmStep 仍调用单步端点', async () => {
    mocks.confirmSessionInitStep.mockImplementationOnce(async () => ({
      ok: true,
      teamInit: {
        ...PROPOSED_STATE,
        phase: 'completed',
        steps: PROPOSED_STATE.steps.map((step) => ({ ...step, status: 'done' })),
      },
    }));

    const { result } = renderHook(() =>
      useTeamInitChecklist({ sessionId: 's1', sessionMetadata: { teamInit: PROPOSED_STATE } }),
    );

    await act(async () => {
      await result.current.confirmStep('bind-tools-per-layer');
    });

    expect(mocks.confirmSessionInitStep).toHaveBeenCalledWith('tok', 's1', 'bind-tools-per-layer');
    expect(mocks.runSessionInit).not.toHaveBeenCalled();
    expect(result.current.pendingStepKey).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.teamInit?.steps[1]?.status).toBe('done');
  });

  it('只读分析步骤自动批量执行，写操作步骤保留待确认', async () => {
    let resolveRun!: (value: InitActionResultMock) => void;
    const runPromise = new Promise<InitActionResultMock>((resolve) => {
      resolveRun = resolve;
    });
    mocks.runSessionInit.mockImplementationOnce(() => runPromise);

    const { result } = renderHook(() =>
      useTeamInitChecklist({
        sessionId: 's-auto',
        sessionMetadata: { teamInit: READ_ONLY_PROPOSED_STATE },
      }),
    );

    await act(async () => {});
    expect(mocks.runSessionInit).toHaveBeenCalledTimes(1);
    expect(mocks.runSessionInit).toHaveBeenCalledWith('tok', 's-auto', [
      'read-project-level1',
      'extract-project-memory',
      'understand-architecture',
    ]);
    expect(result.current.pendingStepKey).toBe('all');
    expect(result.current.runningStepKeys).toEqual([
      'read-project-level1',
      'extract-project-memory',
      'understand-architecture',
    ]);

    const afterReadOnly: TeamInitState = {
      ...READ_ONLY_PROPOSED_STATE,
      phase: 'in_progress',
      steps: READ_ONLY_PROPOSED_STATE.steps.map((step) =>
        step.key === 'bind-tools-per-layer' ? step : { ...step, status: 'done' },
      ),
    };
    await act(async () => {
      resolveRun({
        ok: true,
        teamInit: afterReadOnly,
        results: [
          { stepKey: 'read-project-level1', ok: true },
          { stepKey: 'extract-project-memory', ok: true },
          { stepKey: 'understand-architecture', ok: true },
        ],
      });
      await runPromise;
    });

    expect(result.current.pendingStepKey).toBeNull();
    expect(result.current.runningStepKeys).toEqual([]);
    expect(
      result.current.teamInit?.steps.find((s) => s.key === 'bind-tools-per-layer')?.status,
    ).toBe('proposed');
    expect(result.current.error).toBeNull();
  });
});
