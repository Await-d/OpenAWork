// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useStreamAttachRetry } from '../../../components/conversation-runtime/attach/use-stream-attach-retry.js';
import { SessionRunStateBar } from '../../../components/conversation-runtime/views/session-run-state-bar.js';
import { useChatSessionRuntimeView } from './use-chat-session-runtime-view.js';

afterEach(cleanup);

function renderRunState(currentSessionId = 'session-1') {
  let retry: ReturnType<typeof useStreamAttachRetry> | undefined;

  function RunState() {
    const attachRetry = useStreamAttachRetry();
    const view = useChatSessionRuntimeView({
      ...attachRetry,
      activeStreamRoundStartedAt: null,
      activeStreamStartedAt: null,
      client: { getActiveStreamSessionId: () => null },
      currentAssistantStreamMessageIdRef: { current: null },
      currentSessionId,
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
      sessionStateStatus: 'running',
      sessionTasks: [],
      streamBuffer: '',
      streamThinkingBlocks: [],
      streamThinkingBuffer: '',
      streaming: false,
      streamingSegments: [],
      token: null,
    });

    React.useLayoutEffect(() => {
      retry = attachRetry;
    }, [attachRetry]);
    return <SessionRunStateBar status="running" reconnecting={view.sessionReconnecting} />;
  }

  render(<RunState />);
  if (!retry) throw new Error('未挂载重试调度器');
  return retry;
}

describe('聊天页会话状态条的重连提示', () => {
  it('正常续跑等待时不显示「会话恢复中」', () => {
    const { scheduleAttachRetry } = renderRunState();

    act(() => scheduleAttachRetry({ sessionId: 'session-1', delayMs: 1000, silent: true }));

    expect(screen.queryByText('会话恢复中')).toBeNull();
  });
});
