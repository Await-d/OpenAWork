// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { GitDiscardResultView, GitStatusView } from '@openAwork/web-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceControlPanel } from './SourceControlPanel.js';

const statusMock = vi.fn<(token: string, path: string) => Promise<GitStatusView>>();
const stageMock =
  vi.fn<(token: string, path: string, paths: readonly string[]) => Promise<GitStatusView>>();
const unstageMock =
  vi.fn<(token: string, path: string, paths: readonly string[]) => Promise<GitStatusView>>();
const discardMock =
  vi.fn<(token: string, path: string, paths: readonly string[]) => Promise<GitDiscardResultView>>();
const undoDiscardMock =
  vi.fn<(token: string, path: string, undoToken: string) => Promise<GitStatusView>>();
const commitMock = vi.fn();
const preflightMock = vi.fn();
const diffMock = vi.fn();
const branchesMock = vi.fn();
const switchBranchMock = vi.fn();
const createBranchMock = vi.fn();
const logMock = vi.fn();
const blameMock = vi.fn();
const conflictMock = vi.fn();
const resolveConflictMock = vi.fn();
const abortConflictMock = vi.fn();
const ignoreMock = vi.fn();
const commitFilesMock = vi.fn();
const remotesMock = vi.fn();
const fetchRemoteMock = vi.fn();
const confirmMock = vi.fn<(options: unknown) => Promise<boolean>>();

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createGitClient: () => ({
      status: statusMock,
      stage: stageMock,
      unstage: unstageMock,
      discard: discardMock,
      undoDiscard: undoDiscardMock,
      commit: commitMock,
      preflight: preflightMock,
      diff: diffMock,
      branches: branchesMock,
      switchBranch: switchBranchMock,
      createBranch: createBranchMock,
      log: logMock,
      blame: blameMock,
      conflict: conflictMock,
      resolveConflict: resolveConflictMock,
      abortConflict: abortConflictMock,
      ignore: ignoreMock,
      commitFiles: commitFilesMock,
      remotes: remotesMock,
      fetchRemote: fetchRemoteMock,
    }),
  };
});

/**
 * 捕获面板对 `workspace.files.changed` 的订阅。
 *
 * 真实 store 会去建 WS 连接，jsdom 里没有网关 —— 这里只留「订阅 / 退订」两个动作，
 * 让用例可以手动投递一帧，验证面板确实会因此重读 status。
 */
const notificationSubscribers = new Set<{
  onWorkspaceFilesChanged?: (event: {
    reason: string;
    sessionId: string | null;
    timestamp: number;
    type: 'workspace.files.changed';
    workspaceRoot: string;
  }) => void;
}>();

vi.mock('../../../stores/notification-events.js', () => ({
  subscribeNotificationEvents: (subscription: {
    onWorkspaceFilesChanged?: (event: {
      reason: string;
      sessionId: string | null;
      timestamp: number;
      type: 'workspace.files.changed';
      workspaceRoot: string;
    }) => void;
  }) => {
    notificationSubscribers.add(subscription);
    return () => {
      notificationSubscribers.delete(subscription);
    };
  },
}));

vi.mock('@openAwork/shared-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/shared-ui')>();
  return { ...actual, confirmAction: (options: unknown) => confirmMock(options) };
});

function makeStatus(
  overrides: Partial<Extract<GitStatusView, { available: true }>> = {},
): GitStatusView {
  return {
    available: true,
    repo: { workTree: '/repo', gitDir: '/repo/.git', prefix: '' },
    branch: { head: 'main', oid: 'abc1234' },
    entries: [],
    etag: 'etag-1',
    ...overrides,
  };
}

const STATUS_WITH_CHANGES = makeStatus({
  entries: [
    { path: 'src/a.ts', index: 'modified', worktree: 'modified' },
    { path: 'src/b.ts', index: null, worktree: 'untracked' },
    { path: 'src/c.ts', index: null, worktree: 'conflicted', conflict: 'both_modified' },
    { path: 'debug.log', index: null, worktree: 'ignored' },
  ],
});

function renderPanel(workspacePath: string | null = '/repo') {
  return render(
    <SourceControlPanel
      enabled
      gatewayUrl="http://gateway.test"
      token="token-1"
      workspacePath={workspacePath}
    />,
  );
}

beforeEach(() => {
  statusMock.mockResolvedValue(STATUS_WITH_CHANGES);
  preflightMock.mockResolvedValue({
    hasUserName: true,
    hasUserEmail: true,
    gpgSignEnabled: false,
    hasHead: true,
  });
  diffMock.mockResolvedValue({ path: 'src/a.ts', scope: 'worktree-vs-head', patch: '' });
  stageMock.mockResolvedValue(STATUS_WITH_CHANGES);
  unstageMock.mockResolvedValue(STATUS_WITH_CHANGES);
  // 默认「没有撤销凭据」：多数用例只关心丢弃本身，撤销另有专门用例。
  discardMock.mockResolvedValue({ status: STATUS_WITH_CHANGES, undo: null });
  undoDiscardMock.mockResolvedValue(STATUS_WITH_CHANGES);
  confirmMock.mockResolvedValue(true);
  // 默认「没有进行中的操作」：多数用例不关心冲突，给了 operation 反而会多渲染提示条。
  conflictMock.mockResolvedValue({ files: [], operation: 'none' });
  // 历史页也要给默认值：切到「历史」tab 的用例（分栏结构那条）会真的触发 loadHistory，
  // 没有返回值时 `result.value.commits` 会在 unhandled rejection 里炸掉整个文件。
  logMock.mockResolvedValue({ commits: [], nextCursor: null });
  commitFilesMock.mockResolvedValue({
    diffBase: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
    files: [],
    ref: 'abc1234',
    truncated: false,
  });
  // 默认「没有远端」：多数用例不关心同步，摆一个必然失败的按钮会干扰断言。
  remotesMock.mockResolvedValue({ remotes: [] });
  fetchRemoteMock.mockResolvedValue({
    detail: '',
    remote: 'origin',
    status: makeStatus(),
  });
  ignoreMock.mockResolvedValue({
    added: ['src/b.ts'],
    ineffective: [],
    skipped: [],
    status: makeStatus(),
  });
  resolveConflictMock.mockResolvedValue(STATUS_WITH_CHANGES);
  abortConflictMock.mockResolvedValue({
    operation: 'merge',
    status: makeStatus(),
  });
});

afterEach(() => {
  cleanup();
  notificationSubscribers.clear();
  vi.clearAllMocks();
});

describe('SourceControlPanel 分组渲染', () => {
  it('冲突 / 暂存 / 未暂存三段分别渲染，ignored 条目被过滤', async () => {
    renderPanel();
    expect(await screen.findByText('c.ts')).toBeTruthy();
    expect(screen.getByRole('region', { name: '合并更改' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '暂存的更改' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '更改' })).toBeTruthy();
    expect(screen.queryByText('debug.log')).toBeNull();
  });

  it('分支与改动总数出现在头部', async () => {
    renderPanel();
    expect(await screen.findByText('main')).toBeTruthy();
    expect(screen.getByTestId('source-control-count').textContent).toBe('3');
  });

  it('工作区干净时给出明确文案而不是空白面板', async () => {
    statusMock.mockResolvedValue(makeStatus());
    renderPanel();
    expect(await screen.findByText('工作区干净，没有未提交的改动。')).toBeTruthy();
  });
});

describe('SourceControlPanel 动作', () => {
  it('点「+」暂存单个文件，并把回传状态覆盖到列表', async () => {
    renderPanel();
    await screen.findByText('b.ts');
    fireEvent.click(screen.getByLabelText('暂存 src/b.ts'));
    await waitFor(() => expect(stageMock).toHaveBeenCalledWith('token-1', '/repo', ['src/b.ts']));
    expect(await screen.findByText('已暂存 1 个文件')).toBeTruthy();
  });

  it('点「−」取消暂存（已暂存条目才渲染该按钮）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByLabelText('取消暂存 src/a.ts'));
    await waitFor(() => expect(unstageMock).toHaveBeenCalledWith('token-1', '/repo', ['src/a.ts']));
  });

  it('丢弃先走 confirmAction；确认后才调 discard', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    // 丢弃按钮只在「更改」段渲染（已暂存段只给取消暂存），所以这里是唯一一个。
    fireEvent.click(screen.getByLabelText('丢弃 src/a.ts 的改动'));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(discardMock).toHaveBeenCalledWith('token-1', '/repo', ['src/a.ts']));
  });

  it('网关下发撤销凭据时，提示条上出现「撤销」按钮', async () => {
    discardMock.mockResolvedValue({
      status: makeStatus(),
      undo: { token: 'undo-1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByLabelText('丢弃 src/a.ts 的改动'));
    const undoButton = await screen.findByRole('button', { name: '撤销' });
    fireEvent.click(undoButton);
    await waitFor(() => expect(undoDiscardMock).toHaveBeenCalledWith('token-1', '/repo', 'undo-1'));
  });

  it('下一条提示顶上来后「撤销」消失（撤销只属于那一次丢弃）', async () => {
    discardMock.mockResolvedValue({
      status: STATUS_WITH_CHANGES,
      undo: { token: 'undo-1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByLabelText('丢弃 src/a.ts 的改动'));
    await screen.findByRole('button', { name: '撤销' });
    // 紧接着暂存另一个文件：新提示会顶掉丢弃提示，撤销按钮必须一起消失，
    // 否则会出现「已暂存 1 个文件」旁边挂着「撤销」的错位（撤销的是丢弃，不是暂存）。
    fireEvent.click(screen.getByLabelText('暂存 src/b.ts'));
    await waitFor(() => expect(screen.queryByRole('button', { name: '撤销' })).toBeNull());
  });

  it('没有撤销凭据时不渲染「撤销」按钮（不承诺做不到的事）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByLabelText('丢弃 src/a.ts 的改动'));
    await waitFor(() => expect(discardMock).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
  });

  it('收到本工作区的 workspace.files.changed 后重读 status（agent 写盘即时可见）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    const callsBefore = statusMock.mock.calls.length;

    // 模拟「agent 刚写了文件」：网关推一帧，面板应当在合并窗口后重读。
    for (const subscriber of notificationSubscribers) {
      subscriber.onWorkspaceFilesChanged?.({
        reason: 'tool_write',
        sessionId: null,
        timestamp: Date.now(),
        type: 'workspace.files.changed',
        workspaceRoot: '/repo',
      });
    }

    await waitFor(() => expect(statusMock.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it('别的工作区的脏标记不触发重读（通道是 user 级的，必须自己过滤）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    const callsBefore = statusMock.mock.calls.length;

    for (const subscriber of notificationSubscribers) {
      subscriber.onWorkspaceFilesChanged?.({
        reason: 'tool_write',
        sessionId: null,
        timestamp: Date.now(),
        type: 'workspace.files.changed',
        workspaceRoot: '/another-repo',
      });
    }

    // 给合并窗口留足时间，确认确实没有多发请求。
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(statusMock.mock.calls.length).toBe(callsBefore);
  });

  it('confirmAction 取消时不调用 discard（破坏性动作必须可反悔）', async () => {
    confirmMock.mockResolvedValue(false);
    renderPanel();
    await screen.findAllByText('a.ts');
    // 丢弃按钮只在「更改」段渲染（已暂存段只给取消暂存），所以这里是唯一一个。
    fireEvent.click(screen.getByLabelText('丢弃 src/a.ts 的改动'));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(discardMock).not.toHaveBeenCalled();
  });

  it('冲突条目不给暂存 / 丢弃按钮（它们对未解决的冲突没有意义）', async () => {
    renderPanel();
    await screen.findByText('c.ts');
    // 冲突行的动作是「选边」，不是「暂存 / 丢弃」：后者在冲突未解决时必然失败，
    // 渲染成禁用按钮只会让人以为功能不支持。
    expect(screen.queryByLabelText('丢弃 src/c.ts 的改动')).toBeNull();
    expect(screen.queryByLabelText('暂存 src/c.ts')).toBeNull();
  });
});

describe('SourceControlPanel 左右分栏', () => {
  it('更改视图的主体带 data-view=changes（CSS 据此横排）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    const body = document.querySelector('.sc-panel__body');
    // 分栏方向由这个属性驱动：丢了它 CSS 就不会横排，且不会有任何报错。
    expect(body?.getAttribute('data-view')).toBe('changes');
  });

  it('历史视图同样是左右分栏（左提交、右该提交改了什么）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByRole('tab', { name: '历史' }));
    await waitFor(() => expect(logMock).toHaveBeenCalled());
    const body = document.querySelector('.sc-panel__body');
    expect(body?.getAttribute('data-view')).toBe('changes');
  });

  it('文件列表与差异区是同一层的两个兄弟节点（横排的前提）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    const lists = document.querySelector('.sc-panel__lists');
    const diff = screen.getByTestId('source-control-diff');
    expect(lists).not.toBeNull();
    expect(lists?.parentElement).toBe(diff.parentElement);
  });
});

describe('SourceControlPanel 提交', () => {
  it('有暂存内容时可提交，提交后清空输入并提示 commit hash', async () => {
    commitMock.mockResolvedValue({ ok: true, commitHash: 'abcdef1234567890', branch: 'main' });
    renderPanel();
    await screen.findAllByText('a.ts');
    const input = screen.getByLabelText('提交信息') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'feat: 暂存并提交' } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(commitMock).toHaveBeenCalledWith('token-1', '/repo', { message: 'feat: 暂存并提交' }),
    );
    expect(await screen.findByText('已提交 abcdef12 · main')).toBeTruthy();
    expect(input.value).toBe('');
  });

  it('勾选「改写上次提交」时以 amend 提交', async () => {
    commitMock.mockResolvedValue({ ok: true, commitHash: 'abcdef1234567890', branch: 'main' });
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.change(screen.getByLabelText('提交信息'), { target: { value: 'fix: 补上遗漏' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(commitMock).toHaveBeenCalledWith('token-1', '/repo', {
        message: 'fix: 补上遗漏',
        amend: true,
      }),
    );
  });

  it('没有暂存内容时提交按钮禁用（避免点了才报错）', async () => {
    statusMock.mockResolvedValue(
      makeStatus({ entries: [{ path: 'src/b.ts', index: null, worktree: 'modified' }] }),
    );
    renderPanel();
    await screen.findByText('b.ts');
    const button = screen.getByRole('button', { name: '提交' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});

describe('SourceControlPanel 空态与错误', () => {
  it('未绑定工作区时只显示空态，不发任何请求', async () => {
    renderPanel(null);
    expect(await screen.findByText('未绑定工作区')).toBeTruthy();
    expect(statusMock).not.toHaveBeenCalled();
  });

  it('非 git 仓库时展示网关给出的原因', async () => {
    statusMock.mockResolvedValue({
      available: false,
      reason: 'not_a_repo',
      message: '该目录不是 git 仓库',
    });
    renderPanel();
    expect(await screen.findByText('该目录不是 git 仓库')).toBeTruthy();
  });

  it('读取状态失败时给出错误文案与重试入口', async () => {
    statusMock.mockRejectedValueOnce(new Error('网关不可达'));
    renderPanel();
    expect(await screen.findByText('读取仓库状态失败')).toBeTruthy();
    expect(screen.getByText('网关不可达')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });
});

describe('SourceControlPanel 冲突解决', () => {
  /** 冲突上下文：merge 中，src/c.ts 两侧都有内容。 */
  function mergeConflict() {
    conflictMock.mockResolvedValue({
      files: [{ hasCurrent: true, hasIncoming: true, path: 'src/c.ts' }],
      operation: 'merge',
    });
  }

  it('有冲突上下文时冲突行给出「我的 / 对方」两个按钮', async () => {
    mergeConflict();
    renderPanel();
    expect(await screen.findByRole('button', { name: /保留我的 src\/c\.ts/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /保留对方的 src\/c\.ts/ })).toBeTruthy();
  });

  it('点「我的」按 current 侧解决', async () => {
    mergeConflict();
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /保留我的 src\/c\.ts/ }));
    await waitFor(() =>
      expect(resolveConflictMock).toHaveBeenCalledWith('token-1', '/repo', 'src/c.ts', 'current'),
    );
  });

  it('点「对方」按 incoming 侧解决', async () => {
    mergeConflict();
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /保留对方的 src\/c\.ts/ }));
    await waitFor(() =>
      expect(resolveConflictMock).toHaveBeenCalledWith('token-1', '/repo', 'src/c.ts', 'incoming'),
    );
  });

  it('那一侧删除了文件时按钮说「接受…删除」，但仍然可点', async () => {
    conflictMock.mockResolvedValue({
      files: [{ hasCurrent: true, hasIncoming: false, path: 'src/c.ts' }],
      operation: 'merge',
    });
    renderPanel();
    const button = await screen.findByRole('button', { name: /接受对方的删除 src\/c\.ts/ });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it('没有冲突上下文时不渲染选边按钮（避免点了没反应的假按钮）', async () => {
    // 默认 mock 是 operation: none、files: []。
    renderPanel();
    await screen.findByText('c.ts');
    expect(screen.queryByRole('button', { name: /保留我的/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /保留对方的/ })).toBeNull();
  });

  it('有进行中的操作时显示说明与「中止」入口', async () => {
    mergeConflict();
    renderPanel();
    expect(await screen.findByText(/正在合并/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '中止' })).toBeTruthy();
  });

  it('冲突说明横跨全宽（不在左列里，否则会被挤成窄条）', async () => {
    mergeConflict();
    renderPanel();
    const hint = await screen.findByText(/正在合并/);
    // 左右分栏后左列只有 260px；说明讲的是整个仓库的状态，必须留在通栏。
    expect(hint.closest('.sc-panel__lists')).toBeNull();
    expect(hint.className).toContain('sc-panel__conflict-hint');
  });

  it('rebase 中的说明不能说成「合并」（两侧含义相反）', async () => {
    conflictMock.mockResolvedValue({
      files: [{ hasCurrent: true, hasIncoming: true, path: 'src/c.ts' }],
      operation: 'rebase',
    });
    renderPanel();
    expect(await screen.findByText(/正在变基/)).toBeTruthy();
  });

  it('点中止先确认，确认后调 abortConflict', async () => {
    mergeConflict();
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '中止' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    await waitFor(() => expect(abortConflictMock).toHaveBeenCalledWith('token-1', '/repo'));
  });

  it('取消确认时不调 abortConflict', async () => {
    mergeConflict();
    confirmMock.mockResolvedValue(false);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '中止' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(abortConflictMock).not.toHaveBeenCalled();
  });
});

describe('SourceControlPanel 忽略文件', () => {
  it('未跟踪条目给「忽略」按钮，已跟踪条目不给', async () => {
    renderPanel();
    await screen.findAllByText('b.ts');
    // src/b.ts 是未跟踪（worktree=untracked）；src/a.ts 是已跟踪的修改。
    expect(screen.getByRole('button', { name: '忽略 src/b.ts' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '忽略 src/a.ts' })).toBeNull();
  });

  it('点忽略后调用 ignore 接口', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '忽略 src/b.ts' }));
    await waitFor(() => expect(ignoreMock).toHaveBeenCalledWith('token-1', '/repo', ['src/b.ts']));
  });

  it('有规则没能生效时给出错误提示（不静默当成成功）', async () => {
    ignoreMock.mockResolvedValue({
      added: ['#weird.txt'],
      ineffective: ['#weird.txt'],
      skipped: [],
      status: makeStatus(),
    });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '忽略 src/b.ts' }));
    // 静默成功会让用户以为文件已被忽略，而它还会继续出现在列表里。
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  });
});

describe('SourceControlPanel 提交详情', () => {
  const COMMIT = {
    authorDate: '2026-12-07T10:00:00+08:00',
    authorEmail: 'a@b.c',
    authorName: '测试',
    hash: 'abc1234def5678',
    parents: [],
    refs: [],
    shortHash: 'abc1234',
    subject: 'feat: 示例提交',
  };

  it('点提交后拉该提交的文件清单并显示', async () => {
    logMock.mockResolvedValue({ commits: [COMMIT], nextCursor: null });
    commitFilesMock.mockResolvedValue({
      files: [
        { path: 'src/a.ts', status: 'modified' },
        { oldPath: 'old.ts', path: 'src/new.ts', status: 'renamed' },
      ],
      ref: COMMIT.hash,
      truncated: false,
    });
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByRole('tab', { name: '历史' }));
    fireEvent.click(await screen.findByRole('button', { name: /feat: 示例提交/ }));

    await waitFor(() =>
      expect(commitFilesMock).toHaveBeenCalledWith('token-1', '/repo', COMMIT.hash),
    );
    expect(await screen.findByText('src/new.ts')).toBeTruthy();
    // rename 的来源路径要显示出来，否则用户以为「凭空多了一个文件」。
    expect(screen.getByText(/old\.ts/)).toBeTruthy();
  });

  it('再点同一条提交会取消选中（不必切换视图才能清空）', async () => {
    logMock.mockResolvedValue({ commits: [COMMIT], nextCursor: null });
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByRole('tab', { name: '历史' }));
    const row = await screen.findByRole('button', { name: /feat: 示例提交/ });
    fireEvent.click(row);
    await waitFor(() => expect(commitFilesMock).toHaveBeenCalledTimes(1));
    fireEvent.click(row);
    await waitFor(() => expect(screen.getByText(/选择左侧任意提交/)).toBeTruthy());
  });

  it('空提交（如合并提交）给出明确说明而不是空白', async () => {
    logMock.mockResolvedValue({ commits: [COMMIT], nextCursor: null });
    commitFilesMock.mockResolvedValue({ files: [], ref: COMMIT.hash, truncated: false });
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByRole('tab', { name: '历史' }));
    fireEvent.click(await screen.findByRole('button', { name: /feat: 示例提交/ }));
    await waitFor(() => expect(commitFilesMock).toHaveBeenCalled());
    expect(await screen.findByText(/没有改动文件/)).toBeTruthy();
  });
});

describe('SourceControlPanel 远程获取', () => {
  it('没有远端时不显示「获取」按钮（点了必然失败的按钮不如不摆）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    expect(screen.queryByTestId('source-control-fetch')).toBeNull();
  });

  it('有远端时显示「获取」，点击后调 fetchRemote', async () => {
    remotesMock.mockResolvedValue({ remotes: [{ name: 'origin', url: 'git@x:y.git' }] });
    renderPanel();
    await screen.findAllByText('a.ts');
    const button = await screen.findByTestId('source-control-fetch');
    fireEvent.click(button);
    await waitFor(() => expect(fetchRemoteMock).toHaveBeenCalledWith('token-1', '/repo', 'origin'));
  });

  it('只有一个远端时传名字；多个远端时不猜（交给执行层报错）', async () => {
    remotesMock.mockResolvedValue({
      remotes: [
        { name: 'origin', url: 'a' },
        { name: 'backup', url: 'b' },
      ],
    });
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(await screen.findByTestId('source-control-fetch'));
    await waitFor(() =>
      expect(fetchRemoteMock).toHaveBeenCalledWith('token-1', '/repo', undefined),
    );
  });
});

describe('SourceControlPanel 提交内的单文件 diff', () => {
  const filesPayload = {
    diffBase: 'parent000',
    files: [{ path: 'src/new.ts', status: 'added' as const }],
    ref: 'abc1234',
    truncated: false,
  };

  async function openCommitFile() {
    logMock.mockResolvedValue({
      commits: [
        {
          authorDate: '2026-12-06T10:00:00Z',
          authorEmail: 'a@b.c',
          authorName: '张三',
          hash: 'abc1234',
          parents: ['parent000'],
          refs: [],
          shortHash: 'abc1234',
          subject: '加了一个文件',
        },
      ],
      nextCursor: null,
    });
    commitFilesMock.mockResolvedValue(filesPayload);
    diffMock.mockResolvedValue({ binary: false, patch: '@@ -0,0 +1 @@\n+x', truncated: false });
    renderPanel();
    await screen.findAllByText('a.ts');
    fireEvent.click(screen.getByRole('tab', { name: '历史' }));
    fireEvent.click(await screen.findByText('加了一个文件'));
    fireEvent.click(await screen.findByText('src/new.ts'));
  }

  it('点文件时用网关下发的 diffBase 当左端（不自己拼 `<hash>^`）', async () => {
    await openCommitFile();

    await waitFor(() =>
      expect(diffMock).toHaveBeenCalledWith('token-1', '/repo', 'src/new.ts', 'ref-vs-ref', {
        fromRef: 'parent000',
        toRef: 'abc1234',
      }),
    );
  });

  it('点「返回」回到文件清单', async () => {
    await openCommitFile();
    const back = await screen.findByTestId('source-control-commit-file-back');
    fireEvent.click(back);

    await waitFor(() => expect(screen.getByText('src/new.ts')).toBeDefined());
    expect(screen.queryByTestId('source-control-commit-file-back')).toBeNull();
  });
});

describe('SourceControlPanel 左列宽度', () => {
  /**
   * jsdom 没有 `Element.prototype.setPointerCapture`，而拖拽手柄在 `pointerdown` 里
   * 会调它 —— 不补的话第一次 pointerdown 就抛错，`dragRef` 永远不赋值，
   * 后续 pointermove 全部静默无效（表现为「拖了没反应」）。
   *
   * **只补测试环境，不改实现**：真实浏览器里 setPointerCapture 是必需的（鼠标移出
   * 手柄后仍要收到 move 事件），删掉它会让拖拽在快速移动时断连。
   */
  beforeEach(() => {
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
  });

  it('左列默认 320px（260px 下深层文件名会被截成 `26120...`）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    const lists = document.querySelector('.sc-panel__lists') as HTMLElement;

    expect(lists.style.width).toBe('320px');
  });

  it('渲染拖拽手柄（label 可被读屏识别）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');

    expect(screen.getByLabelText('调整文件列表宽度')).toBeTruthy();
  });

  it('拖动时把位移累加到宽度上', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    const handle = screen.getByLabelText('调整文件列表宽度');

    // pointerdown 记录起点，随后 pointermove 的 delta 就是位移。
    fireEvent.pointerDown(handle, { clientX: 320, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 400, pointerId: 1 });

    const lists = document.querySelector('.sc-panel__lists') as HTMLElement;
    // 320（默认） + 80（位移） = 400
    expect(lists.style.width).toBe('400px');
  });

  it('宽度被夹在 220–640 之间（拖到极端值不会压没差异区）', async () => {
    renderPanel();
    await screen.findAllByText('a.ts');
    const handle = screen.getByLabelText('调整文件列表宽度');
    const lists = () => document.querySelector('.sc-panel__lists') as HTMLElement;

    fireEvent.pointerDown(handle, { clientX: 320, pointerId: 1 });
    // 往左猛拖 500px：不能低于 220，否则差异区被挤到不可用。
    fireEvent.pointerMove(handle, { clientX: -180, pointerId: 1 });
    expect(lists().style.width).toBe('220px');

    // 再往右猛拖 2000px：不能高于 640。
    fireEvent.pointerMove(handle, { clientX: 1820, pointerId: 1 });
    expect(lists().style.width).toBe('640px');
  });
});

describe('SourceControlPanel 差异区可滚动', () => {
  /**
   * 这条契约靠 CSS 生效，且**失效时没有任何报错** —— 只有页面表现成「滚不动」。
   *
   * 根因回顾：`.sc-panel__diff-body` 必须是 flex 容器，`UnifiedCodeDiff` 根节点的
   * `flex: 1 1 auto / min-height: 0` 才生效。父级是 block 时它按内容撑开（实测 300 行
   * patch 撑到 4950px），内部滚动容器的 `maxHeight: 100%` 相对那个大盒子算，
   * 永远不产生滚动条。
   *
   * jsdom 不做布局计算，所以这里断言**源码契约**（样式表里那一行还在），
   * 真实渲染效果由 Chromium 探针验证（见方案 §7.20）。
   */
  it('.sc-panel__diff-body 是 flex 容器（否则 diff 按内容撑开、滚不动）', async () => {
    const { readFile } = await import('node:fs/promises');
    const { resolve } = await import('node:path');
    // 不能用 `import.meta.url`：本文件跑在 jsdom 环境，其 URL 不是 file: 协议，
    // `fileURLToPath` 会直接抛 `The URL must be of scheme file`。
    // vitest 的 cwd 是 apps/web（`--root`），从这里拼相对路径最稳。
    const cssPath = resolve(
      process.cwd(),
      'src/components/session-review/source-control/SourceControlPanel.css',
    );
    const source = await readFile(cssPath, 'utf8');

    const rule = source.match(/\.sc-panel__diff-body\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    const body = rule?.[1] ?? '';

    expect(body).toMatch(/display:\s*flex/);
    expect(body).toMatch(/flex-direction:\s*column/);
    // min-height: 0 与 display:flex 缺一不可：少了它 flex 子项不能收缩到内容高度以下。
    expect(body).toMatch(/min-height:\s*0/);
  });

  it('.sc-panel__diff 在横排下带纵向约束（缺了会把提交框挤出可视区）', async () => {
    const { readFile } = await import('node:fs/promises');
    const { resolve } = await import('node:path');
    const cssPath = resolve(
      process.cwd(),
      'src/components/session-review/source-control/SourceControlPanel.css',
    );
    const source = await readFile(cssPath, 'utf8');

    // 这条规则在 `[data-view='changes']` 作用域下，匹配时要把选择器算进去。
    const rule = source.match(
      /\.sc-panel__body\[data-view='changes'\]\s*\.sc-panel__diff\s*\{([^}]*)\}/,
    );
    expect(rule).not.toBeNull();
    const body = rule?.[1] ?? '';

    // flex 子项默认 min-height:auto = 不小于内容高度 → 长 diff 会撑破整行。
    expect(body).toMatch(/min-height:\s*0/);
    // 横排时父级是 align-items:stretch，子级仍要有确定高度才能把 100% 传给滚动容器。
    expect(body).toMatch(/height:\s*100%/);
    expect(body).toMatch(/overflow:\s*hidden/);
  });
});

describe('SourceControlPanel 目录级忽略', () => {
  it('未跟踪目录显示「忽略目录」而不是「忽略」（整棵子树都会被忽略）', async () => {
    statusMock.mockResolvedValue(
      makeStatus({
        entries: [
          { index: null, path: 'node_modules/', worktree: 'untracked' },
          { index: null, path: 'scratch.txt', worktree: 'untracked' },
        ],
      }),
    );
    renderPanel();

    const dirButton = await screen.findByRole('button', { name: '忽略目录 node_modules/' });
    const fileButton = screen.getByRole('button', { name: '忽略 scratch.txt' });

    expect(dirButton.textContent).toBe('忽略目录');
    expect(fileButton.textContent).toBe('忽略');
    expect(dirButton.getAttribute('title')).toContain('整个目录');
  });

  it('点「忽略目录」把带尾斜杠的路径原样交给网关（执行层靠它判目录）', async () => {
    statusMock.mockResolvedValue(
      makeStatus({
        entries: [{ index: null, path: 'dist/', worktree: 'untracked' }],
      }),
    );
    ignoreMock.mockResolvedValue({
      added: ['dist/'],
      ineffective: [],
      skipped: [],
      status: makeStatus(),
    });
    renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: '忽略目录 dist/' }));

    await waitFor(() => expect(ignoreMock).toHaveBeenCalledWith('token-1', '/repo', ['dist/']));
  });
});
