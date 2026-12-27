// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  replyPermissionRequest: vi.fn(async (): Promise<void> => undefined),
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

function makePendingPermission(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'perm-1',
    targetSessionId: 'target-session-1',
    toolName: 'bash',
    scope: 'bash pwd',
    reason: '读取目录',
    riskLevel: 'low',
    previewAction: 'bash pwd',
    status: 'pending',
    ...overrides,
  };
}

function makePendingPermissionRequest(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'perm-1',
    sessionId: 'target-session-1',
    toolName: 'bash',
    scope: 'bash pwd',
    reason: '读取目录',
    riskLevel: 'low',
    previewAction: 'bash pwd',
    status: 'pending',
    createdAt: '2026-07-16T07:30:45.000Z',
    ...overrides,
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

  it('其它会话广播空列表不会清掉当前会话的待审批弹窗', async () => {
    let emitPendingChange:
      ((sessionId: string, permission: unknown, permissions?: unknown[]) => void) | null = null;
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        emitPendingChange = onChange;
        onChange('target-session-1', makePendingPermission(), [makePendingPermission()]);
        return () => undefined;
      },
    );

    render(<FloatingPermissionPrompt />);
    expect(await screen.findByText('bash')).toBeTruthy();

    await act(async () => {
      emitPendingChange?.('other-session', null, []);
    });

    expect(screen.getByText('bash')).toBeTruthy();
    expect(mocks.createPermissionsListPending).not.toHaveBeenCalled();
  });

  it('本会话收到未确认消解的空广播时先 listPending 确认，不直接清掉弹窗', async () => {
    let emitPendingChange:
      ((sessionId: string, permission: unknown, permissions?: unknown[]) => void) | null = null;
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        emitPendingChange = onChange;
        onChange('target-session-1', makePendingPermission(), [makePendingPermission()]);
        return () => undefined;
      },
    );
    mocks.createPermissionsListPending.mockResolvedValue([makePendingPermissionRequest()]);

    render(<FloatingPermissionPrompt />);
    expect(await screen.findByText('bash')).toBeTruthy();

    await act(async () => {
      emitPendingChange?.('target-session-1', null, []);
    });

    await waitFor(() => {
      expect(mocks.createPermissionsListPending).toHaveBeenCalledWith(
        'token-test',
        'target-session-1',
      );
    });
    expect(screen.getByText('bash')).toBeTruthy();
  });

  it('deciding 状态的权限展示「正在裁决」且按钮禁用、点击不提交', async () => {
    const decidingPermission = makePendingPermission({
      requestId: 'perm-deciding',
      status: 'deciding',
    });
    mocks.sessionsClientGet.mockResolvedValue({
      id: 'target-session-1',
      title: '裁决中会话',
      role_layer: null,
      metadata_json: '{}',
    });
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        onChange('target-session-1', decidingPermission, [decidingPermission]);
        return () => undefined;
      },
    );

    render(<FloatingPermissionPrompt />);

    expect(await screen.findByText('父代理正在自动裁决，请稍候…')).toBeTruthy();
    const allowOnce = screen.getByRole('button', { name: '允许一次' }) as HTMLButtonElement;
    expect(allowOnce.disabled).toBe(true);
    fireEvent.click(allowOnce);
    expect(mocks.replyPermissionRequest).not.toHaveBeenCalled();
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

  it('同一会话的多条待审批请求合并成一个弹窗展示', async () => {
    const permissions = [
      makePendingPermission({ requestId: 'perm-a', scope: 'bash ls', previewAction: 'bash ls' }),
      makePendingPermission({ requestId: 'perm-b', scope: 'bash pwd', previewAction: 'bash pwd' }),
    ];
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        onChange('target-session-1', permissions[0], permissions);
        return () => undefined;
      },
    );

    render(<FloatingPermissionPrompt />);

    const dialog = await screen.findByTestId('batch-permission-prompt');
    expect(dialog.textContent).toContain('共 2 项');
    expect(screen.getByTestId('batch-permission-item-perm-a')).toBeTruthy();
    expect(screen.getByTestId('batch-permission-item-perm-b')).toBeTruthy();
  });

  it('逐条批准后只移除该条，剩余条目继续展示（不重新弹整个批次）', async () => {
    const permissions = [
      makePendingPermission({ requestId: 'perm-a', scope: 'bash ls', previewAction: 'bash ls' }),
      makePendingPermission({ requestId: 'perm-b', scope: 'bash pwd', previewAction: 'bash pwd' }),
    ];
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        onChange('target-session-1', permissions[0], permissions);
        return () => undefined;
      },
    );
    mocks.createPermissionsListPending.mockResolvedValue([
      makePendingPermissionRequest({
        requestId: 'perm-b',
        scope: 'bash pwd',
        previewAction: 'bash pwd',
      }),
    ]);

    render(<FloatingPermissionPrompt />);

    const firstItem = await screen.findByTestId('batch-permission-item-perm-a');
    fireEvent.click(within(firstItem).getByRole('button', { name: '允许一次' }));

    await waitFor(() => {
      expect(mocks.replyPermissionRequest).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'perm-a', decision: 'once' }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId('batch-permission-prompt')).toBeNull();
    });
    // 剩余一条回落到单条完整弹窗（带三档授权范围）。
    expect(await screen.findByRole('button', { name: '本会话允许' })).toBeTruthy();
    expect(screen.queryByTestId('batch-permission-item-perm-a')).toBeNull();
  });

  it('全部允许一次会逐条提交当前批次的所有请求', async () => {
    const permissions = [
      makePendingPermission({ requestId: 'perm-a', scope: 'bash ls', previewAction: 'bash ls' }),
      makePendingPermission({ requestId: 'perm-b', scope: 'bash pwd', previewAction: 'bash pwd' }),
    ];
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        onChange('target-session-1', permissions[0], permissions);
        return () => undefined;
      },
    );

    render(<FloatingPermissionPrompt />);

    fireEvent.click(await screen.findByRole('button', { name: '全部允许一次' }));

    await waitFor(() => {
      expect(mocks.replyPermissionRequest).toHaveBeenCalledTimes(2);
    });
    const replyCalls = mocks.replyPermissionRequest.mock.calls as unknown as Array<
      [{ requestId: string; decision: string }]
    >;
    expect(replyCalls.map((call) => call[0].requestId)).toEqual(['perm-a', 'perm-b']);
    expect(replyCalls.every((call) => call[0].decision === 'once')).toBe(true);
    await waitFor(() => {
      expect(screen.queryByTestId('batch-permission-prompt')).toBeNull();
    });
  });

  it('批量拒绝时级联产生的 409 视为已处理，不报错', async () => {
    const permissions = [
      makePendingPermission({ requestId: 'perm-a', scope: 'bash ls', previewAction: 'bash ls' }),
      makePendingPermission({ requestId: 'perm-b', scope: 'bash pwd', previewAction: 'bash pwd' }),
    ];
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        onChange('target-session-1', permissions[0], permissions);
        return () => undefined;
      },
    );
    mocks.replyPermissionRequest.mockResolvedValueOnce(undefined).mockRejectedValueOnce(
      Object.assign(new Error('权限请求已处理，无法重复提交。'), {
        status: 409,
        data: { error: '权限请求已处理，无法重复提交。' },
      }),
    );

    render(<FloatingPermissionPrompt />);

    fireEvent.click(await screen.findByRole('button', { name: '全部拒绝' }));

    await waitFor(() => {
      expect(mocks.replyPermissionRequest).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByTestId('batch-permission-prompt')).toBeNull();
    });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('错过实时事件时由握手快照恢复同会话的全部待审批请求', async () => {
    mocks.subscribeSessionPendingPermission.mockImplementation(() => () => undefined);
    mocks.wsSnapshotProvider = () => ({
      notifications: [
        {
          id: 'notif-1',
          title: '等待权限 · bash',
          body: 'requestId=perm-2\n读取目录\nbash pwd\nbash pwd\nlow',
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
      makePendingPermissionRequest({ requestId: 'perm-2', sessionId: 'target-session-2' }),
      makePendingPermissionRequest({
        requestId: 'perm-3',
        sessionId: 'target-session-2',
        scope: 'bash ls',
        previewAction: 'bash ls',
      }),
    ]);
    mocks.sessionsClientGet.mockResolvedValue({
      id: 'target-session-2',
      title: '恢复出来的批量审批',
      role_layer: null,
      metadata_json: '{}',
    });

    render(<FloatingPermissionPrompt />);

    const dialog = await screen.findByTestId('batch-permission-prompt');
    expect(dialog.textContent).toContain('共 2 项');
    expect(screen.getByTestId('batch-permission-item-perm-2')).toBeTruthy();
    expect(screen.getByTestId('batch-permission-item-perm-3')).toBeTruthy();
  });

  it('同会话第一条通知对应请求已处理时，仍能由后续通知恢复该会话的待审批列表', async () => {
    mocks.subscribeSessionPendingPermission.mockImplementation(() => () => undefined);
    mocks.wsSnapshotProvider = () => ({
      notifications: [
        {
          id: 'notif-stale',
          title: '等待权限 · bash',
          body: 'requestId=perm-gone\n读取目录\nbash pwd\nbash pwd\nlow',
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
        {
          id: 'notif-live',
          title: '等待权限 · bash',
          body: 'requestId=perm-2\n读取目录\nbash pwd\nbash pwd\nlow',
          eventType: 'permission_asked',
          kind: 'actionable',
          sessionId: 'target-session-2',
          status: 'unread',
          readAt: null,
          actedAt: null,
          archivedAt: null,
          expiresAt: null,
          createdAt: '2026-07-16T07:30:46.000Z',
        },
      ],
    });
    mocks.createPermissionsListPending.mockResolvedValue([
      makePendingPermissionRequest({ requestId: 'perm-2', sessionId: 'target-session-2' }),
      makePendingPermissionRequest({
        requestId: 'perm-3',
        sessionId: 'target-session-2',
        scope: 'bash ls',
        previewAction: 'bash ls',
      }),
    ]);
    mocks.sessionsClientGet.mockResolvedValue({
      id: 'target-session-2',
      title: '恢复出来的批量审批',
      role_layer: null,
      metadata_json: '{}',
    });

    render(<FloatingPermissionPrompt />);

    const dialog = await screen.findByTestId('batch-permission-prompt');
    expect(dialog.textContent).toContain('共 2 项');
    expect(screen.getByTestId('batch-permission-item-perm-2')).toBeTruthy();
    expect(screen.getByTestId('batch-permission-item-perm-3')).toBeTruthy();
    // 同会话多条通知复用一次 listPending 结果，而不是每条通知都发 HTTP。
    expect(mocks.createPermissionsListPending).toHaveBeenCalledTimes(1);
  });

  it('审批后对齐列表返回的旧响应不会把已处理的条目重新弹回', async () => {
    const permissions = [
      makePendingPermission({ requestId: 'perm-a', scope: 'bash ls', previewAction: 'bash ls' }),
      makePendingPermission({ requestId: 'perm-b', scope: 'bash pwd', previewAction: 'bash pwd' }),
    ];
    let emitPendingChange:
      ((sessionId: string, permission: unknown, permissions?: unknown[]) => void) | null = null;
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        emitPendingChange = onChange;
        onChange('target-session-1', permissions[0], permissions);
        return () => undefined;
      },
    );
    const listPendingDeferred = createDeferred<unknown[]>();
    mocks.createPermissionsListPending.mockReturnValue(listPendingDeferred.promise);

    render(<FloatingPermissionPrompt />);

    const firstItem = await screen.findByTestId('batch-permission-item-perm-a');
    fireEvent.click(within(firstItem).getByRole('button', { name: '允许一次' }));

    await waitFor(() => {
      expect(mocks.createPermissionsListPending).toHaveBeenCalledWith(
        'token-test',
        'target-session-1',
      );
    });
    // 旧响应仍包含已处理的 perm-a：必须被本地已处理记录过滤掉，不能重新弹回。
    await act(async () => {
      listPendingDeferred.resolve([
        makePendingPermissionRequest({
          requestId: 'perm-a',
          scope: 'bash ls',
          previewAction: 'bash ls',
        }),
        makePendingPermissionRequest({
          requestId: 'perm-b',
          scope: 'bash pwd',
          previewAction: 'bash pwd',
        }),
      ]);
    });

    expect(screen.queryByTestId('batch-permission-prompt')).toBeNull();
    expect(screen.queryByTestId('batch-permission-item-perm-a')).toBeNull();
    expect(screen.queryByText('bash ls')).toBeNull();
    expect(screen.getByText('bash pwd')).toBeTruthy();

    // 外部广播迟到的旧列表同样不能把已处理条目写回弹窗。
    await act(async () => {
      emitPendingChange?.('target-session-1', permissions[0], permissions);
    });
    expect(screen.queryByTestId('batch-permission-prompt')).toBeNull();
    expect(screen.queryByTestId('batch-permission-item-perm-a')).toBeNull();
  });

  it('握手恢复的旧列表不会恢复本地已处理掉的请求', async () => {
    let emitPendingChange:
      ((sessionId: string, permission: unknown, permissions?: unknown[]) => void) | null = null;
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        emitPendingChange = onChange;
        return () => undefined;
      },
    );
    mocks.wsSnapshotProvider = () => ({
      notifications: [
        {
          id: 'notif-hydrate',
          title: '等待权限 · bash',
          body: 'requestId=perm-hydrate\n读取目录\nbash pwd\nbash pwd\nlow',
          eventType: 'permission_asked',
          kind: 'actionable',
          sessionId: 'target-session-1',
          status: 'unread',
          readAt: null,
          actedAt: null,
          archivedAt: null,
          expiresAt: null,
          createdAt: '2026-07-16T07:30:45.000Z',
        },
      ],
    });
    const hydrateDeferred = createDeferred<unknown[]>();
    mocks.createPermissionsListPending.mockReturnValue(hydrateDeferred.promise);
    mocks.sessionsClientGet.mockResolvedValue({
      id: 'target-session-1',
      title: '普通会话',
      role_layer: null,
      metadata_json: '{}',
    });

    render(<FloatingPermissionPrompt />);

    await waitFor(() => {
      expect(mocks.createPermissionsListPending).toHaveBeenCalledWith(
        'token-test',
        'target-session-1',
      );
    });
    // 恢复请求在途期间到达的审批被用户处理掉。
    await act(async () => {
      emitPendingChange?.('target-session-1', makePendingPermission(), [makePendingPermission()]);
    });
    fireEvent.click(await screen.findByRole('button', { name: '允许一次' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    });

    // 迟到的旧列表仍含已处理的请求：握手恢复同样不能把它弹回来。
    await act(async () => {
      hydrateDeferred.resolve([
        makePendingPermissionRequest({
          requestId: 'perm-1',
          sessionId: 'target-session-1',
        }),
      ]);
    });

    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(screen.queryByText('bash pwd')).toBeNull();
  });

  it('批量提交进行中列表降为一条时，单条弹窗保持禁用，防止并发重复提交', async () => {
    const permissions = [
      makePendingPermission({ requestId: 'perm-a', scope: 'bash ls', previewAction: 'bash ls' }),
      makePendingPermission({ requestId: 'perm-b', scope: 'bash pwd', previewAction: 'bash pwd' }),
    ];
    mocks.subscribeSessionPendingPermission.mockImplementation(
      (onChange: (sessionId: string, permission: unknown, permissions?: unknown[]) => void) => {
        onChange('target-session-1', permissions[0], permissions);
        return () => undefined;
      },
    );
    const firstReply = createDeferred<void>();
    const secondReply = createDeferred<void>();
    mocks.replyPermissionRequest
      .mockImplementationOnce(() => firstReply.promise)
      .mockImplementationOnce(() => secondReply.promise);

    render(<FloatingPermissionPrompt />);
    fireEvent.click(await screen.findByRole('button', { name: '全部允许一次' }));

    firstReply.resolve();
    await waitFor(() => {
      expect(screen.queryByTestId('batch-permission-prompt')).toBeNull();
    });
    // 列表从 2 条降为 1 条，回落到单条弹窗；批量流程尚未结束，按钮必须保持禁用。
    const allowOnceButton = (await screen.findByRole('button', {
      name: '允许一次',
    })) as HTMLButtonElement;
    expect(allowOnceButton.disabled).toBe(true);
    expect((screen.getByRole('button', { name: '本会话允许' }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    secondReply.resolve();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    });
  });
});
