// @vitest-environment jsdom
/**
 * useTeamRuntimeReferenceActions · createSession 刷新去重测试
 *
 * 创建成功后不再在 action 内 await collaboration.refresh()（由外层 handleSubmitDraft
 * 统一刷新一次 workspace snapshot），同时乐观写入 createdSessionInfo 并给出成功反馈。
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import type {
  TeamClient,
  TeamRuntimeSessionRecord,
  TeamWorkspaceDetail,
} from '@openAwork/web-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTeamRuntimeReferenceActions } from './team-runtime-reference-actions.js';
import { createBlankTeamSessionDraft } from './team-session-creation.types.js';

const WORKSPACE: TeamWorkspaceDetail = {
  id: 'tw-1',
  name: 'Workspace A',
  description: null,
  visibility: 'private',
  defaultWorkingRoot: '/workspace/demo',
  defaultTeamRoster: [],
  createdByUserId: 'user-1',
  createdAt: '2026-05-26T08:00:00.000Z',
  updatedAt: '2026-05-26T08:00:00.000Z',
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useTeamRuntimeReferenceActions createSession', () => {
  it('创建后不在 action 内重复 refresh，而是乐观写入新会话并返回 id', async () => {
    const refresh = vi.fn(async () => true);
    const createSessionMock = vi.fn(async () => ({ id: 's-new', title: null }));
    const setCreatedSessionInfo = vi.fn();
    const setLocalFeedback = vi.fn();
    const setSessionActionBusy = vi.fn();

    const collaboration = {
      applyRuntimeDiagnosticsPreview: vi.fn(),
      createMessage: vi.fn(async () => true),
      createSharedSessionComment: vi.fn(async () => true),
      createTask: vi.fn(async () => true),
      members: [],
      refresh,
      replySharedQuestion: vi.fn(async () => true),
      replySharedSessionPermission: vi.fn(async () => true),
      setSelectedSharedSessionId: vi.fn(),
      tasks: [],
      updateTask: vi.fn(async () => true),
    };

    const { result } = renderHook(() =>
      useTeamRuntimeReferenceActions({
        accessToken: 'tok',
        activeSharedSession: null,
        activeWorkspace: WORKSPACE,
        collaboration: collaboration as never,
        effectiveSessions: [] as TeamRuntimeSessionRecord[],
        effectiveSharedSessions: [],
        options: { workspaces: [WORKSPACE] },
        selectedRuntimeScopeSessionId: null,
        setCreatedSessionInfo,
        setLocalFeedback,
        setSessionActionBusy,
        teamClient: { createSession: createSessionMock } as unknown as TeamClient,
      }),
    );

    const draft = {
      ...createBlankTeamSessionDraft('tw-1', [], '/workspace/demo'),
      title: '我的团队',
    };

    let createdId: string | null = null;
    await act(async () => {
      createdId = await result.current.createSession(draft);
    });

    expect(createdId).toBe('s-new');
    expect(createSessionMock).toHaveBeenCalledTimes(1);
    expect(createSessionMock).toHaveBeenCalledWith(
      'tok',
      'tw-1',
      expect.objectContaining({
        title: '我的团队',
        source: { kind: 'blank' },
        workingDirectory: '/workspace/demo',
      }),
    );
    expect(refresh).not.toHaveBeenCalled();
    expect(setCreatedSessionInfo).toHaveBeenCalledWith({ id: 's-new', title: '我的团队' });
    expect(setLocalFeedback).toHaveBeenCalledWith({
      message: '已创建团队会话',
      tone: 'success',
    });
    expect(setSessionActionBusy).toHaveBeenLastCalledWith(false);
  });
});
