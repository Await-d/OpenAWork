// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HandoffEntry } from '../../../stores/team/team-events.js';
import { useTeamMiddleArea } from './use-team-middle-area.js';

const { toastMock } = vi.hoisted(() => ({ toastMock: vi.fn() }));

vi.mock('../../../components/common/feedback/ToastNotification.js', () => ({
  toast: toastMock,
}));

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

function baseParams(overrides: Record<string, unknown> = {}) {
  const teamClient = {
    resumeAllRuntimeSessions: vi.fn(),
    runRuntimeAlertRemediation: vi.fn(),
  };
  return {
    accessToken: 'token',
    clarificationItems: [],
    data: { defaultReceptionSessionId: 'root' } as never,
    effectiveFocusMode: false,
    effectiveMode: 'running' as const,
    effectiveWorkspaceGroups: [],
    isClassicWorkbench: false,
    isMobile: false,
    isSelectedSharedSession: false,
    layerNodesMap: new Map(),
    middleTab: 'conversation' as const,
    pauseResumeBusy: false,
    refreshWorkspaceSnapshot: vi.fn(),
    scopedHandoffs: [] as HandoffEntry[],
    selectedRuntimeSessionScope: new Set(['root']),
    selectedTeam: null,
    selectedTeamId: 'root',
    setFocusMode: vi.fn(),
    teamClient,
    ...overrides,
  };
}

afterEach(() => {
  toastMock.mockReset();
});

describe('useTeamMiddleArea', () => {
  it('运行中即使仍有旧失败，输入建议也优先返回 running 而不是 failure', () => {
    const params = baseParams({
      effectiveMode: 'running',
      scopedHandoffs: [failedHandoff()],
    });
    const { result } = renderHook(() => useTeamMiddleArea(params as never));

    expect(result.current.failedTaskCount).toBe(1);
    expect(result.current.suggestionContext).toBe('running');
  });

  it('空闲且有未处置失败时给出 failure 建议', () => {
    const params = baseParams({
      effectiveMode: 'idle',
      scopedHandoffs: [failedHandoff()],
    });
    const { result } = renderHook(() => useTeamMiddleArea(params as never));

    expect(result.current.suggestionContext).toBe('failure');
  });

  it('失败态不再叠加建议气泡：首屏已有卡点卡 / 提示卡 / 诊断简报在讲同一件事', () => {
    const params = baseParams({
      effectiveMode: 'idle',
      scopedHandoffs: [failedHandoff()],
    });
    const { result } = renderHook(() => useTeamMiddleArea(params as never));

    expect(result.current.suggestionContext).toBe('failure');
    expect(result.current.showErrorDiagnostics).toBe(true);
    expect(result.current.showSmartSuggestion).toBe(false);
  });

  it('空闲无失败时仍保留建议气泡，方便首轮直接填需求', () => {
    const params = baseParams({ effectiveMode: 'idle' });
    const { result } = renderHook(() => useTeamMiddleArea(params as never));

    expect(result.current.suggestionContext).toBe('idle');
    expect(result.current.showSmartSuggestion).toBe(true);
  });

  it('会话仍在生成中时即使无活跃 handoff 也不显示空闲建议气泡', () => {
    const params = baseParams({
      effectiveMode: 'idle',
      selectedTeam: { id: 'root', status: 'running' },
    });
    const { result } = renderHook(() => useTeamMiddleArea(params as never));

    expect(result.current.suggestionContext).toBe('running');
    expect(result.current.showSmartSuggestion).toBe(false);
  });

  it('可恢复失败的一键重试走 handoff-failure remediation，而不是 resume-all', async () => {
    const params = baseParams({
      scopedHandoffs: [failedHandoff({ recoverableFailure: true })],
    });
    params.teamClient.runRuntimeAlertRemediation.mockResolvedValue({
      resetCount: 1,
      staleCandidateCount: 1,
    });
    const { result } = renderHook(() => useTeamMiddleArea(params as never));

    await act(async () => {
      await result.current.handleRetryFailed();
    });

    expect(params.teamClient.runRuntimeAlertRemediation).toHaveBeenCalledWith(
      'token',
      'handoff-failure',
      { sessionId: 'root' },
    );
    expect(params.teamClient.resumeAllRuntimeSessions).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith(
      expect.stringContaining('1 个失败任务重试请求'),
      'success',
    );
  });

  it('没有可恢复失败时回退 resume-all，且 0 恢复时给出准确提示', async () => {
    const params = baseParams({
      scopedHandoffs: [failedHandoff()],
    });
    params.teamClient.resumeAllRuntimeSessions.mockResolvedValue({
      resumedHandoffCount: 0,
      resumedSessionCount: 0,
    });
    const { result } = renderHook(() => useTeamMiddleArea(params as never));

    await act(async () => {
      await result.current.handleRetryFailed();
    });

    expect(params.teamClient.resumeAllRuntimeSessions).toHaveBeenCalledWith('token', 'root');
    expect(toastMock).toHaveBeenCalledWith(
      expect.stringContaining('没有可自动重试的失败任务'),
      'warning',
    );
  });
});
