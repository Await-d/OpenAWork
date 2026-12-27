import type {
  SessionFileChangesSummary,
  SharedSessionDetailRecord,
  SharedSessionSummaryRecord,
} from '@openAwork/web-client';
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const storeState = vi.hoisted(() => ({
  clarificationItems: [] as Array<{
    id: string;
    status: 'pending' | 'answered' | 'dismissed';
    sessionId: string;
    question: string;
  }>,
  nodes: new Map<
    string,
    {
      parentSessionId: string | null;
      roleLayer: 'reception' | 'pm1' | 'pm2' | 'executor';
      sessionId: string;
      state: 'idle' | 'running' | 'completed' | 'failed' | 'pending' | 'claimed' | 'cancelled';
    }
  >(),
}));

const sessionHandoffState = vi.hoisted(() => ({
  bySessionId: new Map<
    string,
    Array<{
      id: string;
      userId: string;
      fromSessionId: string;
      fromRoleLayer: 'reception' | 'pm1' | 'pm2';
      toRoleLayer: 'pm1' | 'pm2' | 'executor';
      toSessionId: string | null;
      payload: Record<string, unknown>;
      state: 'completed' | 'running' | 'failed';
      claimToken: string | null;
      claimedAt: string | null;
      startedAt: string | null;
      completedAt: string | null;
      failureReason: string | null;
      recoverableFailure?: boolean;
      retryCount: number;
      createdAt: string;
      updatedAt: string;
    }>
  >(),
}));
const useSessionHandoffsCalls = vi.hoisted(() => [] as Array<string | null>);

const reviewDispositionArgs = vi.hoisted(() => ({
  calls: [] as Array<{ focusHandoffId: string | null | undefined; sessionId: string | null }>,
}));
const mockRuntimeReferenceData = vi.hoisted(() => ({
  activeSharedSession: null as SharedSessionDetailRecord | null,
  runRuntimeAlertRemediation: vi.fn(async () => true),
  sharedSessionLoading: false,
  sharedSessions: [] as SharedSessionSummaryRecord[],
}));
const artifactState = vi.hoisted(() => ({
  hasContent: true,
}));

vi.mock('../../../../../stores/team/team-events.js', () => ({
  useClarificationStore: (
    selector: (state: { items: typeof storeState.clarificationItems }) => unknown,
  ) =>
    selector({
      items: storeState.clarificationItems,
    }),
  useLayerStore: (selector: (state: { nodes: typeof storeState.nodes }) => unknown) =>
    selector({
      nodes: storeState.nodes,
    }),
}));

vi.mock('../../data/team-runtime-reference-data.js', () => ({
  useTeamRuntimeReferenceViewData: () => mockRuntimeReferenceData,
}));

vi.mock('../../hooks/use-session-handoffs.js', () => ({
  useSessionHandoffs: (sessionId: string | null) => ({
    ...(useSessionHandoffsCalls.push(sessionId), {}),
    applyPreview: vi.fn(),
    error: null,
    handoffs: sessionId ? (sessionHandoffState.bySessionId.get(sessionId) ?? []) : [],
    loading: false,
    refresh: vi.fn(),
  }),
}));

vi.mock('../../hooks/use-review-disposition.js', () => ({
  useReviewDisposition: (sessionId: string | null, focusHandoffId?: string | null) => {
    reviewDispositionArgs.calls.push({ focusHandoffId, sessionId });
    return {
      action: null,
      escalationRound: 0,
      pm2HandoffId: null,
      pm2HandoffState: null,
      reason: null,
      loading: false,
      error: null,
    };
  },
}));

vi.mock('./use-team-artifact-data.js', () => ({
  useTeamArtifactData: () => ({
    artifactError: null,
    artifactLoading: false,
    planArtifact: artifactState.hasContent
      ? {
          id: 'plan-1',
          title: 'plan',
          phase: 'plan',
          content:
            '| 宪法条目 | 状态 | 说明 |\n| --- | --- | --- |\n| 文件边界 | ⚠️ | 计划文件偏大 |\n| 测试覆盖 | ✅ | 已覆盖 |\n| 权限控制 | ❌ | 缺少权限校验 |',
        }
      : null,
    refreshArtifacts: vi.fn(),
    reviewArtifact: null,
    specArtifact: null,
    tasksArtifact: null,
  }),
}));

vi.mock('./ClarificationsPanel.js', () => ({
  ClarificationsPanel: ({ filterSessionId }: { filterSessionId?: string | null }) => (
    <div data-testid="clarifications-filter">{filterSessionId ?? 'null'}</div>
  ),
}));

vi.mock('./ArtifactChainWizard.js', () => ({
  ArtifactChainWizard: ({
    constitutionWarnings,
  }: {
    constitutionWarnings: Array<{ clause: string; note: string; status: string }>;
  }) => (
    <div
      data-testid="artifact-chain-wizard"
      data-constitution-warning-count={String(constitutionWarnings.length)}
      data-constitution-warning-statuses={constitutionWarnings.map((item) => item.status).join(',')}
    />
  ),
}));

vi.mock('./DispatchPackageView.js', () => ({
  DispatchPackageView: () => <div data-testid="dispatch-package-view" />,
}));

vi.mock('./ReviewReportView.js', () => ({
  ReviewReportView: () => <div data-testid="review-report-view" />,
}));

vi.mock('./SessionTreeView.js', () => ({
  SessionTreeView: () => <div data-testid="session-tree-view" />,
}));

vi.mock('./RunningHandoffCancelList.js', () => ({
  RunningHandoffCancelList: () => <div data-testid="running-handoff-cancel-list" />,
}));

vi.mock('../../shell/controls/FailureFlowIndicator.js', () => ({
  FailureFlowIndicator: () => <div data-testid="failure-flow-indicator" />,
}));

import { TeamArtifactSection } from './TeamArtifactSection.js';

function createHandoffRecord() {
  return {
    id: 'handoff-pm2',
    userId: 'user-1',
    fromSessionId: 'session-pm1',
    fromRoleLayer: 'pm1' as const,
    toRoleLayer: 'pm2' as const,
    toSessionId: 'session-pm2',
    payload: {},
    state: 'completed' as const,
    claimToken: null,
    claimedAt: null,
    startedAt: null,
    completedAt: '2026-06-03T10:00:00.000Z',
    failureReason: null,
    retryCount: 0,
    createdAt: '2026-06-03T09:00:00.000Z',
    updatedAt: '2026-06-03T10:00:00.000Z',
  };
}

function createReceptionToPm1Handoff() {
  return {
    id: 'handoff-pm1',
    userId: 'user-1',
    fromSessionId: 'session-reception',
    fromRoleLayer: 'reception' as const,
    toRoleLayer: 'pm1' as const,
    toSessionId: 'session-pm1',
    payload: {},
    state: 'running' as const,
    claimToken: null,
    claimedAt: null,
    startedAt: null,
    completedAt: null,
    failureReason: null,
    retryCount: 0,
    createdAt: '2026-06-03T08:00:00.000Z',
    updatedAt: '2026-06-03T08:10:00.000Z',
  };
}

function createReviewerDispatchHandoff() {
  return {
    id: 'handoff-reviewer',
    userId: 'user-1',
    fromSessionId: 'session-pm2',
    fromRoleLayer: 'pm2' as const,
    toRoleLayer: 'executor' as const,
    toSessionId: 'session-reviewer',
    payload: {},
    state: 'running' as const,
    claimToken: null,
    claimedAt: null,
    startedAt: null,
    completedAt: null,
    failureReason: null,
    retryCount: 0,
    createdAt: '2026-06-03T10:05:00.000Z',
    updatedAt: '2026-06-03T10:10:00.000Z',
  };
}

function createRecoverableFailedPm2Handoff() {
  return {
    id: 'handoff-pm2-failed',
    userId: 'user-1',
    fromSessionId: 'session-pm1',
    fromRoleLayer: 'pm1' as const,
    toRoleLayer: 'pm2' as const,
    toSessionId: 'session-pm2',
    payload: {},
    state: 'completed' as const,
    claimToken: null,
    claimedAt: null,
    startedAt: null,
    completedAt: '2026-06-03T10:00:00.000Z',
    failureReason: 'runner-fail',
    retryCount: 1,
    recoverableFailure: true,
    createdAt: '2026-06-03T09:00:00.000Z',
    updatedAt: '2026-06-03T10:00:00.000Z',
  };
}

function createSharedSummary(
  overrides: Partial<SharedSessionSummaryRecord> = {},
): SharedSessionSummaryRecord {
  return {
    createdAt: '2026-06-05T08:00:00.000Z',
    permission: 'operate',
    sessionId: 'shared-1',
    shareCreatedAt: '2026-06-05T08:00:00.000Z',
    shareUpdatedAt: '2026-06-05T08:12:00.000Z',
    sharedByEmail: 'owner@example.com',
    stateStatus: 'running',
    title: '共享会话 A',
    updatedAt: '2026-06-05T08:12:00.000Z',
    workspacePath: '/workspace/shared',
    ...overrides,
  };
}

function createFileChangesSummary(
  overrides: Partial<SessionFileChangesSummary> = {},
): SessionFileChangesSummary {
  return {
    latestSnapshotAt: '2026-06-05T09:20:00.000Z',
    latestSnapshotRef: 'snapshot-1',
    latestSnapshotScopeKind: 'scope',
    snapshotCount: 3,
    sourceKinds: ['session_snapshot', 'structured_tool_diff'],
    totalAdditions: 12,
    totalDeletions: 3,
    totalFileDiffs: 4,
    ...overrides,
  };
}

function createSharedDetail(
  overrides: Partial<SharedSessionDetailRecord> = {},
): SharedSessionDetailRecord {
  return {
    comments: [
      {
        authorEmail: 'peer@example.com',
        content: '请补充说明',
        createdAt: '2026-06-05T08:30:00.000Z',
        id: 'comment-1',
        sessionId: 'shared-1',
      },
    ],
    pendingPermissions: [
      {
        createdAt: '2026-06-05T08:10:00.000Z',
        previewAction: '写入 apps/web/src/pages/team/runtime/tabs/tasks/TeamArtifactSection.tsx',
        reason: '需要更新共享产物页',
        requestId: 'permission-1',
        riskLevel: 'medium',
        scope: 'write apps/web/src/pages/team/runtime/tabs/tasks/TeamArtifactSection.tsx',
        sessionId: 'shared-1',
        status: 'pending',
        toolName: 'write_file',
      },
    ],
    pendingQuestions: [
      {
        createdAt: '2026-06-05T08:11:00.000Z',
        questions: [
          {
            header: '目标',
            options: [],
            question: '共享产物页是否要展示文件变更快照？',
          },
        ],
        requestId: 'question-1',
        sessionId: 'shared-1',
        status: 'pending',
        title: '确认共享产物展示范围',
        toolName: 'request_user_input',
      },
    ],
    presence: [
      {
        active: true,
        firstSeenAt: '2026-06-05T08:00:00.000Z',
        lastSeenAt: '2026-06-05T08:12:00.000Z',
        viewerEmail: 'viewer@example.com',
        viewerUserId: 'viewer-1',
      },
    ],
    share: createSharedSummary(),
    session: {
      createdAt: Date.parse('2026-06-05T08:00:00.000Z'),
      fileChangesSummary: createFileChangesSummary(),
      id: 'shared-1',
      messages: [
        {
          content: [{ text: '共享运行已经产出第一版任务与产物摘要。', type: 'text' }],
          createdAt: Date.parse('2026-06-05T08:20:00.000Z'),
          id: 'message-1',
          role: 'assistant',
        },
      ],
    },
    ...overrides,
  };
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  useSessionHandoffsCalls.length = 0;
  reviewDispositionArgs.calls = [];
  mockRuntimeReferenceData.activeSharedSession = null;
  mockRuntimeReferenceData.runRuntimeAlertRemediation.mockReset().mockResolvedValue(true);
  mockRuntimeReferenceData.sharedSessionLoading = false;
  mockRuntimeReferenceData.sharedSessions = [];
  artifactState.hasContent = true;
  storeState.clarificationItems = [
    {
      id: 'clarification-1',
      question: '需要确认导出格式',
      sessionId: 'session-pm1',
      status: 'pending',
    },
  ];
  storeState.nodes = new Map([
    [
      'session-reception',
      {
        parentSessionId: null,
        roleLayer: 'reception',
        sessionId: 'session-reception',
        state: 'running',
      },
    ],
    [
      'session-pm2',
      {
        parentSessionId: 'session-pm1',
        roleLayer: 'pm2',
        sessionId: 'session-pm2',
        state: 'running',
      },
    ],
    [
      'session-reviewer',
      {
        parentSessionId: 'session-pm2',
        roleLayer: 'executor',
        sessionId: 'session-reviewer',
        state: 'running',
      },
    ],
  ]);
  sessionHandoffState.bySessionId = new Map([
    ['session-pm2', [createHandoffRecord(), createReviewerDispatchHandoff()]],
    ['session-reviewer', [createReviewerDispatchHandoff()]],
  ]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TeamArtifactSection', () => {
  it('当前选中 PM2 会话时，待澄清面板会跟随对应的 PM1 artifact session', () => {
    render(<TeamArtifactSection selectedTeamId="session-pm2" />);

    expect(screen.getByTestId('clarifications-filter').textContent).toBe('session-pm1');
  });

  it('当前选中 reception 会话且只推进到 PM1 时，待澄清面板也会回溯到 PM1 session', () => {
    sessionHandoffState.bySessionId = new Map([
      ['session-reception', [createReceptionToPm1Handoff()]],
    ]);

    render(<TeamArtifactSection selectedTeamId="session-reception" />);

    expect(screen.getByTestId('clarifications-filter').textContent).toBe('session-pm1');
  });

  it('当前选中 reception 会话时，会继续补拉 PM1 与 PM2 两跳 handoff 上下文', () => {
    sessionHandoffState.bySessionId = new Map([
      ['session-reception', [createReceptionToPm1Handoff()]],
      ['session-pm1', [createHandoffRecord()]],
      ['session-pm2', [createHandoffRecord(), createReviewerDispatchHandoff()]],
    ]);

    render(<TeamArtifactSection selectedTeamId="session-reception" />);

    expect(useSessionHandoffsCalls).toContain('session-pm1');
    expect(useSessionHandoffsCalls).toContain('session-pm2');
  });

  it('无法回溯到 PM1 时，待澄清面板回退到当前选中会话', () => {
    sessionHandoffState.bySessionId = new Map([['session-pm2', []]]);

    render(<TeamArtifactSection selectedTeamId="session-pm2" />);

    expect(screen.getByTestId('clarifications-filter').textContent).toBe('session-pm2');
  });

  it('当前选中下游子会话时，失败分流会回溯到 PM2 会话上下文', () => {
    render(<TeamArtifactSection selectedTeamId="session-reviewer" />);

    expect(reviewDispositionArgs.calls.at(-1)?.sessionId).toBe('session-pm2');
  });

  it('会把计划中的宪法检查结果传给 PM1 规划向导', () => {
    render(<TeamArtifactSection selectedTeamId="session-pm2" />);

    const wizard = screen.getByTestId('artifact-chain-wizard');
    expect(wizard.getAttribute('data-constitution-warning-count')).toBe('2');
    expect(wizard.getAttribute('data-constitution-warning-statuses')).toBe('warning,conflict');
  });

  it('展示本次编排深度与被截断的派发清单', () => {
    sessionHandoffState.bySessionId = new Map([
      [
        'session-reception',
        [{ ...createReceptionToPm1Handoff(), payload: { orchestrationDepth: 'L2' } }],
      ],
      [
        'session-pm1',
        [
          {
            ...createHandoffRecord(),
            resultJson: {
              parsedCount: 12,
              dispatchedCount: 8,
              cap: 8,
              truncated: 4,
              undispatched: [
                { taskId: 'T009', title: '导出账单' },
                { taskId: 'T010', title: '对账补偿' },
              ],
            },
          },
        ],
      ],
    ]);

    render(<TeamArtifactSection selectedTeamId="session-reception" />);

    expect(screen.getByText('本次按L2（同模块改动）执行')).toBeTruthy();
    expect(screen.getByText(/派发统计：解析 12 \/ 派发 8 \/ 上限 8 \/ 被截断 4/)).toBeTruthy();
    expect(screen.getByText('T009: 导出账单')).toBeTruthy();
    expect(screen.getByText('T010: 对账补偿')).toBeTruthy();
  });

  it('聚焦某个 handoff 时显示它自己的统计，并标注来源而不混用最新任务', () => {
    const olderStats = {
      ...createHandoffRecord(),
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      updatedAt: '2026-06-03T09:00:00.000Z',
      resultJson: { parsedCount: 5, dispatchedCount: 5, cap: 8, truncated: 0 },
    };
    const newerStats = {
      ...createHandoffRecord(),
      id: 'bbbbbbbb-2222-4222-8222-222222222222',
      updatedAt: '2026-06-03T11:00:00.000Z',
      resultJson: { parsedCount: 12, dispatchedCount: 8, cap: 8, truncated: 4 },
    };
    sessionHandoffState.bySessionId = new Map([['session-pm2', [olderStats, newerStats]]]);

    render(
      <TeamArtifactSection
        selectedTeamId="session-pm2"
        focusHandoffId="aaaaaaaa-1111-4111-8111-111111111111"
      />,
    );

    // 聚焦的是较旧那条，就应显示它的解析数，而不是更新的那条
    expect(screen.getByText(/派发统计：解析 5 \/ 派发 5 \/ 上限 8/)).toBeTruthy();
    expect(screen.queryByText(/派发统计：解析 12/)).toBeNull();
  });

  it('聚焦不到对应记录时回退到最新统计，并标注来源 handoff', () => {
    sessionHandoffState.bySessionId = new Map([
      [
        'session-pm2',
        [
          {
            ...createHandoffRecord(),
            id: 'cccccccc-3333-4333-8333-333333333333',
            resultJson: { parsedCount: 12, dispatchedCount: 8, cap: 8, truncated: 4 },
          },
        ],
      ],
    ]);

    render(
      <TeamArtifactSection
        selectedTeamId="session-pm2"
        focusHandoffId="dddddddd-4444-4444-8444-444444444444"
      />,
    );

    expect(screen.getByText(/派发统计：解析 12 \/ 派发 8 \/ 上限 8 \/ 被截断 4/)).toBeTruthy();
    expect(screen.getByText(/来自 handoff #cccccccc/)).toBeTruthy();
  });

  it('后端未记录深度与派发统计时不渲染该区块，避免展示空数据', () => {
    sessionHandoffState.bySessionId = new Map([
      ['session-reception', [createReceptionToPm1Handoff()]],
    ]);

    render(<TeamArtifactSection selectedTeamId="session-reception" />);

    expect(screen.queryByText(/本次按 L/)).toBeNull();
    expect(screen.queryByText(/派发统计/)).toBeNull();
  });

  it('聚焦到可恢复失败 handoff 时会展示行级重试按钮，并按 handoffId 触发 remediation', async () => {
    sessionHandoffState.bySessionId = new Map([
      ['session-reviewer', [createReviewerDispatchHandoff()]],
      ['session-pm2', [createRecoverableFailedPm2Handoff(), createReviewerDispatchHandoff()]],
    ]);

    render(
      <TeamArtifactSection focusHandoffId="handoff-pm2-failed" selectedTeamId="session-reviewer" />,
    );

    fireEvent.click(screen.getByRole('button', { name: '重试失败 handoff handoff-pm2-failed' }));

    await waitFor(() => {
      expect(mockRuntimeReferenceData.runRuntimeAlertRemediation).toHaveBeenCalledWith(
        'handoff-failure',
        {
          handoffId: 'handoff-pm2-failed',
          sessionId: 'session-pm2',
        },
      );
    });
  });

  it('规划阶段失败且没有产物时，空态展示失败原因和重试入口', async () => {
    artifactState.hasContent = false;
    storeState.clarificationItems = [];
    storeState.nodes = new Map();
    sessionHandoffState.bySessionId = new Map([
      [
        'session-reception',
        [
          {
            ...createReceptionToPm1Handoff(),
            id: 'handoff-failed',
            state: 'failed',
            failureReason: 'planning-generation-failed: 生成超时；需要用户介入',
            recoverableFailure: true,
          },
        ],
      ],
    ]);

    render(<TeamArtifactSection selectedTeamId="session-reception" />);

    expect(screen.getByTestId('team-tab-failure-summary')).toBeTruthy();
    expect(screen.getByText('生成超时')).toBeTruthy();
    expect(screen.getByText('任务失败，暂无可读产物')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试失败任务 handoff-failed' }));

    await waitFor(() => {
      expect(mockRuntimeReferenceData.runRuntimeAlertRemediation).toHaveBeenCalledWith(
        'handoff-failure',
        { handoffId: 'handoff-failed', sessionId: 'session-reception' },
      );
    });
  });

  it('选中共享会话时，会直接展示共享输出、待处理协作项和变更快照', () => {
    mockRuntimeReferenceData.sharedSessions = [createSharedSummary()];
    mockRuntimeReferenceData.activeSharedSession = createSharedDetail();

    render(<TeamArtifactSection selectedTeamId="shared-1" />);

    expect(screen.getByTestId('shared-artifact-view')).toBeTruthy();
    expect(screen.getByText('共享会话 A')).toBeTruthy();
    expect(screen.getByTestId('shared-artifact-output').textContent).toContain(
      '共享运行已经产出第一版任务与产物摘要。',
    );
    expect(screen.getByText('待审批权限 1')).toBeTruthy();
    expect(screen.getByText('待回答问题 1')).toBeTruthy();
    expect(screen.getByText('变更文件')).toBeTruthy();
    expect(screen.queryByTestId('clarifications-filter')).toBeNull();
  });
});
