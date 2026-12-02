// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FloatingPermissionPrompt } from './FloatingPermissionPrompt.js';

const mocks = vi.hoisted(() => ({
  createNotificationsList: vi.fn(),
  createPermissionsListPending: vi.fn(),
  getSessionPendingInteractionSnapshot: vi.fn(() => ({
    pendingPermissionBySession: new Map(),
    pendingQuestionBySession: new Map(),
  })),
  navigate: vi.fn(),
  subscribeSessionPendingPermission: vi.fn(),
  requestCurrentSessionRefresh: vi.fn(),
  requestSessionListRefresh: vi.fn(),
  replyPermissionRequest: vi.fn(async () => undefined),
  toast: vi.fn(),
  sessionsClientGet: vi.fn(),
  /** 记录「向 WS 主动索要快照」的次数——用于断言切换会话时不再发 HTTP。 */
  requestSnapshotSpy: vi.fn(),
  /** 握手快照的数据源（服务端 `sync` 帧）。默认无通知。 */
  wsSnapshotProvider: null as null | (() => { notifications: unknown[] }),
}));

vi.mock('react-router', () => ({
  useLocation: () => ({ pathname: '/chat/current-chat-session' }),
  useNavigate: () => mocks.navigate,
}));

vi.mock('../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector?: (state: { accessToken: string; gatewayUrl: string }) => unknown) => {
    const authState = {
      accessToken: 'token-test',
      gatewayUrl: 'https://gateway.test',
    };
    return typeof selector === 'function' ? selector(authState) : authState;
  },
}));

vi.mock('../../../utils/session/session-list-events.js', () => ({
  getSessionPendingInteractionSnapshot: mocks.getSessionPendingInteractionSnapshot,
  requestCurrentSessionRefresh: mocks.requestCurrentSessionRefresh,
  requestSessionListRefresh: mocks.requestSessionListRefresh,
  subscribeSessionPendingPermission: mocks.subscribeSessionPendingPermission,
}));

vi.mock('../../../utils/permission/permission-reply.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../utils/permission/permission-reply.js')>();
  return {
    ...actual,
    replyPermissionRequest: mocks.replyPermissionRequest,
  };
});

vi.mock('../../common/feedback/ToastNotification.js', () => ({
  toast: mocks.toast,
}));

vi.mock('@openAwork/web-client', () => ({
  createNotificationsClient: () => ({
    list: mocks.createNotificationsList,
  }),
  createPermissionsClient: () => ({
    listPending: mocks.createPermissionsListPending,
  }),
  createSessionsClient: () => ({
    get: mocks.sessionsClientGet,
  }),
  /**
   * 复刻服务端协议：建连即下发全量 `sync` 快照。恢复待审批弹层的数据由此而来，
   * 不再有 15s 轮询去补「错过的实时事件」。
   */
  createNotificationEventsConnection: (input: { handlers: unknown }) => {
    const handlers = input.handlers as {
      onSnapshot?: (snapshot: {
        browserBroadcasts: unknown[];
        notifications: unknown[];
        pendingActionableCount: number;
        /** 解析后的会话运行态（本 mock 绕过 `parseSessionStates`，必须自行提供）。 */
        sessionStates: { sessionId: string; stateStatus: 'idle' | 'running' | 'paused' }[];
      }) => void;
    };
    queueMicrotask(() => {
      const source = mocks.wsSnapshotProvider?.();
      if (!source) return;
      handlers.onSnapshot?.({
        ...source,
        browserBroadcasts: [],
        pendingActionableCount: 0,
        /**
         * 同 `NotificationCenter.test.tsx`：真实连接的 `sessionStates` 由解析层
         * 收窄成数组，本 mock 绕过了解析，漏掉它会让 store 的
         * `for (const entry of snapshot.sessionStates)` 抛 `is not iterable`。
         */
        sessionStates: [],
      });
    });
    return {
      close: () => undefined,
      requestSnapshot: () => mocks.requestSnapshotSpy(),
    };
  },
}));

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.createNotificationsList.mockResolvedValue([]);
  mocks.createPermissionsListPending.mockResolvedValue([]);
  mocks.wsSnapshotProvider = () => ({ notifications: [] });
  mocks.subscribeSessionPendingPermission.mockImplementation((onChange) => {
    onChange('target-session-1', {
      requestId: 'perm-1',
      targetSessionId: 'target-session-1',
      toolName: 'bash',
      scope: 'bash pwd',
      reason: '读取目录',
      riskLevel: 'low',
      previewAction: 'bash pwd',
    });
    return () => undefined;
  });
});

afterEach(() => {
  cleanup();
});

describe('FloatingPermissionPrompt', () => {
  it('普通 chat 会话仍跳转到 /chat/:sessionId', async () => {
    mocks.sessionsClientGet.mockResolvedValue({
      id: 'target-session-1',
      title: '普通会话',
      role_layer: null,
      metadata_json: '{}',
    });

    render(<FloatingPermissionPrompt />);

    const sessionButton = await screen.findByRole('button', { name: '普通会话' });
    fireEvent.click(sessionButton);

    expect(mocks.navigate).toHaveBeenCalledWith('/chat/target-session-1');
  });

  it('team 会话会跳转到所属工作区而不是 /chat/:sessionId', async () => {
    mocks.sessionsClientGet.mockResolvedValue({
      id: 'target-session-1',
      title: '执行层会话',
      role_layer: 'executor',
      metadata_json: JSON.stringify({ teamWorkspaceId: 'workspace-1' }),
    });

    render(<FloatingPermissionPrompt />);

    const sessionButton = await screen.findByRole('button', { name: '执行层会话' });
    fireEvent.click(sessionButton);

    await waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith('/team/workspace-1?sessionId=target-session-1');
    });
  });

  it('回复返回中文 409 时会关闭弹层并 toast 提示', async () => {
    mocks.replyPermissionRequest.mockRejectedValueOnce(
      Object.assign(new Error('权限请求已处理，无法重复提交。'), {
        status: 409,
        data: { error: '权限请求已处理，无法重复提交。' },
      }),
    );

    render(<FloatingPermissionPrompt />);

    const allowOnce = await screen.findByRole('button', { name: '允许一次' });
    fireEvent.click(allowOnce);

    await waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith(
        '权限请求已被处理，已重新同步状态。',
        'warning',
        4200,
      );
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    });
    expect(mocks.requestSessionListRefresh).toHaveBeenCalled();
  });

  it('错过实时事件时由握手快照恢复待审批弹层', async () => {
    mocks.subscribeSessionPendingPermission.mockImplementation(() => () => undefined);
    mocks.wsSnapshotProvider = () => ({
      notifications: [
        {
          id: 'notif-1',
          title: '等待权限 · write',
          body: 'requestId=perm-2\n写入工作区文件\nwrite /tmp/demo.md\nwrite:workspace\nhigh',
          eventType: 'permission_asked',
          kind: 'actionable',
          sessionId: 'target-session-2',
          status: 'unread',
          readAt: null,
          actedAt: null,
          archivedAt: null,
          expiresAt: null,
          createdAt: '2026-07-16T07:30:45.000Z',
        },
      ],
    });
    mocks.createPermissionsListPending.mockResolvedValue([
      {
        requestId: 'perm-2',
        sessionId: 'target-session-2',
        toolName: 'write',
        scope: 'write:workspace',
        reason: '写入工作区文件',
        riskLevel: 'high',
        previewAction: 'write /tmp/demo.md',
        status: 'pending',
        createdAt: '2026-07-16T07:30:45.000Z',
      },
    ]);
    mocks.sessionsClientGet.mockResolvedValue({
      id: 'target-session-2',
      title: '恢复出来的审批',
      role_layer: null,
      metadata_json: '{}',
    });

    render(<FloatingPermissionPrompt />);

    expect(await screen.findByText('write')).toBeTruthy();
    expect(await screen.findByRole('button', { name: '恢复出来的审批' })).toBeTruthy();
    await waitFor(() => {
      expect(mocks.createPermissionsListPending).toHaveBeenCalledWith(
        'token-test',
        'target-session-2',
      );
    });
    // 快照已含完整通知列表，恢复弹层不必再走一次 HTTP。
    expect(mocks.createNotificationsList).not.toHaveBeenCalled();
  });

  it('切换会话的 null 广播不触发 HTTP,且无待审批时不做多余 WS 往返', async () => {
    // 初始快照为空 → 没有任何可恢复的待审批项,切换会话应完全静默。
    mocks.wsSnapshotProvider = () => ({ notifications: [] });
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown) => void) => {
        onChange('switched-session', null);
        return () => undefined;
      },
    );

    render(<FloatingPermissionPrompt />);

    await waitFor(() => {
      expect(mocks.subscribeSessionPendingPermission).toHaveBeenCalled();
    });

    // 既不发 GET /notifications,也不向 WS 索要快照——这是「不每次切会话就发请求」的核心断言。
    expect(mocks.createNotificationsList).not.toHaveBeenCalled();
    expect(mocks.requestSnapshotSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
  });
});
