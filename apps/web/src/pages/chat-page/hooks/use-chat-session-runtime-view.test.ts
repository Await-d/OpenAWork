// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';

import type { PendingPermissionRequest, PendingQuestionRequest } from '@openAwork/web-client';
import { useChatSessionRuntimeView } from './use-chat-session-runtime-view.js';

function createDeps(
  overrides: Partial<Parameters<typeof useChatSessionRuntimeView>[0]> = {},
): Parameters<typeof useChatSessionRuntimeView>[0] {
  return {
    activeStreamRoundStartedAt: null,
    // 刚发送 5 秒内：宽限窗口仍生效，但不得盖过待处理交互 / paused。
    activeStreamStartedAt: Date.now(),
    attachRetryReconnectingSessionId: null,
    client: { getActiveStreamSessionId: () => null },
    currentAssistantStreamMessageIdRef: { current: null },
    currentSessionId: 'session-1',
    inlinePermissionPendingDecision: null,
    inlineQuestionReplyStatus: null,
    isPageActive: true,
    isSessionLoading: false,
    isSessionSnapshotReady: true,
    latestUpstreamSummary: null,
    pendingPermissions: [],
    pendingQuestions: [],
    recoveredStreamSnapshot: null,
    recoveryActiveStream: null,
    reportedStreamUsage: null,
    sessionModesHydrated: true,
    sessionStateStatus: 'idle',
    sessionTasks: [],
    streamBuffer: '',
    streamThinkingBlocks: [],
    streamThinkingBuffer: '',
    streaming: false,
    streamingSegments: [],
    token: 'token-1',
    ...overrides,
  };
}

describe('useChatSessionRuntimeView — 刚发送宽限期不吞掉待处理交互', () => {
  it('5 秒内有待回答提问时仍返回 paused，避免误判空闲撞 SESSION_PENDING_INTERACTION', () => {
    const { result } = renderHook(() =>
      useChatSessionRuntimeView(
        createDeps({
          pendingQuestions: [{ requestId: 'q1', status: 'pending' } as PendingQuestionRequest],
          sessionStateStatus: 'paused',
        }),
      ),
    );

    expect(result.current.remoteSessionBusyState).toBe('paused');
    expect(result.current.composerSessionBusyState).toBe('paused');
  });

  it('5 秒内有待审批权限时仍返回 paused', () => {
    const { result } = renderHook(() =>
      useChatSessionRuntimeView(
        createDeps({
          pendingPermissions: [{ requestId: 'p1', status: 'pending' } as PendingPermissionRequest],
          sessionStateStatus: 'running',
        }),
      ),
    );

    expect(result.current.remoteSessionBusyState).toBe('paused');
  });

  it('5 秒内 sessionStateStatus 已为 paused 时即使待办列表暂未就绪也返回 paused', () => {
    const { result } = renderHook(() =>
      useChatSessionRuntimeView(createDeps({ sessionStateStatus: 'paused' })),
    );

    expect(result.current.remoteSessionBusyState).toBe('paused');
  });

  it('5 秒内无待办且状态为 idle 时仍按宽限返回 null（保留原行为）', () => {
    const { result } = renderHook(() => useChatSessionRuntimeView(createDeps()));

    expect(result.current.remoteSessionBusyState).toBeNull();
  });
});
