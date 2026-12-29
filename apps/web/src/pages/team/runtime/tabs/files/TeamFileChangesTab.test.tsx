// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamChangeScope } from '../../data/team-change-access.js';
import { TeamFileChangesTab } from './TeamFileChangesTab.js';

const mocks = vi.hoisted(() => ({
  createSessionsClient: vi.fn(),
  getFileChanges: vi.fn(),
  getSharedFileChanges: vi.fn(),
  useReviewPanelFileChanges: vi.fn(),
  resolveSharedReviewCapabilities: vi.fn((permission: string) => ({
    artifacts: false,
    close: false,
    decide: false,
    reviewComments: false,
    revertBlock: false,
    sendComments: false,
    permission,
  })),
  ownerCapabilities: {
    artifacts: true,
    close: false,
    decide: true,
    reviewComments: true,
    revertBlock: true,
    sendComments: true,
  },
  panelProps: null as Record<string, unknown> | null,
}));

vi.mock('@openAwork/web-client', () => ({
  createSessionsClient: mocks.createSessionsClient,
}));

vi.mock('../../../../../components/session-review/review/ReviewPanelTab.js', () => ({
  ReviewPanelTab: (props: Record<string, unknown>) => {
    mocks.panelProps = props;
    return <div data-testid="review-panel-tab" />;
  },
}));

vi.mock('../../../../../components/session-review/review/review-panel-capabilities.js', () => ({
  TEAM_OWNER_REVIEW_CAPABILITIES: mocks.ownerCapabilities,
  resolveSharedReviewCapabilities: mocks.resolveSharedReviewCapabilities,
}));

vi.mock('../../../../../components/session-review/review/use-review-panel-file-changes.js', () => ({
  useReviewPanelFileChanges: mocks.useReviewPanelFileChanges,
}));

const OWNER_SCOPE: TeamChangeScope = {
  sessionId: 'session-1',
  workspacePath: '/repo/session',
  access: { kind: 'owner' },
};

const SHARED_SCOPE: TeamChangeScope = {
  sessionId: 'shared-1',
  workspacePath: '/repo/shared',
  access: { kind: 'shared', permission: 'comment' },
};

beforeEach(() => {
  mocks.createSessionsClient.mockReset();
  mocks.getFileChanges.mockReset();
  mocks.getSharedFileChanges.mockReset();
  mocks.useReviewPanelFileChanges.mockReset();
  mocks.resolveSharedReviewCapabilities.mockClear();
  mocks.panelProps = null;
  mocks.createSessionsClient.mockReturnValue({
    getFileChanges: mocks.getFileChanges,
    getSharedFileChanges: mocks.getSharedFileChanges,
  });
  mocks.useReviewPanelFileChanges.mockReturnValue({ kind: 'waiting', message: '等待会话上下文' });
});

afterEach(() => {
  cleanup();
});

describe('TeamFileChangesTab', () => {
  it('gatewayUrl 为 null 时渲染空态提示，不挂载审查面板', () => {
    render(
      <TeamFileChangesTab gatewayUrl={null} token="token-1" scope={OWNER_SCOPE} revision={0} />,
    );

    expect(screen.getByRole('status').textContent).toContain('未连接到网关');
    expect(screen.queryByTestId('review-panel-tab')).toBeNull();
    expect(mocks.useReviewPanelFileChanges).not.toHaveBeenCalled();
  });

  it('owner 会话合并整棵会话树的文件变更并使用团队 owner 能力集', async () => {
    const projection = { fileDiffs: [], snapshots: [], summary: { snapshotCount: 0 } };
    mocks.getFileChanges.mockResolvedValue(projection);

    render(
      <TeamFileChangesTab
        gatewayUrl="https://gateway.test"
        token="token-1"
        scope={OWNER_SCOPE}
        revision={4}
      />,
    );

    expect(mocks.createSessionsClient).toHaveBeenCalledWith('https://gateway.test');
    expect(mocks.useReviewPanelFileChanges).toHaveBeenCalledWith({
      gatewayUrl: 'https://gateway.test',
      opened: true,
      revision: 4,
      sessionId: 'session-1',
      token: 'token-1',
      loadFileChanges: expect.any(Function),
    });
    const hookInput = mocks.useReviewPanelFileChanges.mock.calls.at(-1)?.[0] as {
      loadFileChanges: (
        token: string,
        sessionId: string,
        options: { includeText: boolean; signal: AbortSignal },
      ) => Promise<unknown>;
    };
    const options = { includeText: true, signal: new AbortController().signal };
    await expect(hookInput.loadFileChanges('token-3', 'session-1', options)).resolves.toBe(
      projection,
    );
    expect(mocks.getFileChanges).toHaveBeenCalledWith('token-3', 'session-1', {
      includeDescendants: true,
      includeText: true,
      signal: options.signal,
    });
    expect(mocks.panelProps).toMatchObject({
      changeScope: 'all',
      diffViewMode: 'unified',
      gatewayUrl: 'https://gateway.test',
      revision: 4,
      sessionId: 'session-1',
      state: { kind: 'waiting', message: '等待会话上下文' },
      token: 'token-1',
      capabilities: mocks.ownerCapabilities,
    });
    expect(mocks.resolveSharedReviewCapabilities).not.toHaveBeenCalled();
  });

  it('共享会话注入 getSharedFileChanges 加载器并按共享权限解析能力', async () => {
    const projection = { fileDiffs: [], snapshots: [], summary: { snapshotCount: 0 } };
    mocks.getSharedFileChanges.mockResolvedValue(projection);
    mocks.createSessionsClient.mockReturnValue({
      getSharedFileChanges: mocks.getSharedFileChanges,
    });

    render(
      <TeamFileChangesTab
        gatewayUrl="https://gateway.test"
        token="token-2"
        scope={SHARED_SCOPE}
        revision={2}
      />,
    );

    expect(mocks.createSessionsClient).toHaveBeenCalledWith('https://gateway.test');
    expect(mocks.resolveSharedReviewCapabilities).toHaveBeenCalledWith('comment');

    const hookInput = mocks.useReviewPanelFileChanges.mock.calls.at(-1)?.[0] as {
      loadFileChanges?: (
        token: string,
        sessionId: string,
        options: { includeText: boolean; signal: AbortSignal },
      ) => Promise<unknown>;
    };
    expect(hookInput.loadFileChanges).toBeTypeOf('function');

    const options = { includeText: true, signal: new AbortController().signal };
    await expect(hookInput.loadFileChanges?.('token-3', 'shared-1', options)).resolves.toBe(
      projection,
    );
    expect(mocks.getSharedFileChanges).toHaveBeenCalledWith('token-3', 'shared-1', {
      ...options,
      includeDescendants: true,
    });
    expect(mocks.panelProps?.capabilities).toEqual(
      mocks.resolveSharedReviewCapabilities.mock.results.at(-1)?.value,
    );
  });

  it('面板交互：切换 scope / viewMode，onReviewMutated 递增本地 revision', () => {
    render(
      <TeamFileChangesTab
        gatewayUrl="https://gateway.test"
        token="token-1"
        scope={OWNER_SCOPE}
        revision={4}
      />,
    );

    act(() => {
      (mocks.panelProps?.onChangeScope as (scope: string) => void)('current');
    });
    expect(mocks.panelProps?.changeScope).toBe('current');

    act(() => {
      (mocks.panelProps?.onChangeViewMode as (mode: string) => void)('split');
    });
    expect(mocks.panelProps?.diffViewMode).toBe('split');

    act(() => {
      (mocks.panelProps?.onReviewMutated as () => void)();
    });
    expect(mocks.panelProps?.revision).toBe(5);
    expect(mocks.useReviewPanelFileChanges).toHaveBeenLastCalledWith(
      expect.objectContaining({ revision: 5 }),
    );
  });
});
