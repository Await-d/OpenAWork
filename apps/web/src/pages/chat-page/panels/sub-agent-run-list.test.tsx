// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import type { Session, SessionTask } from '@openAwork/web-client';
import type { BackgroundTaskRow } from './background-task-model.js';
import {
  buildSubAgentRunItems,
  SubAgentRunList,
  type SubAgentRunItem,
} from './sub-agent-run-list.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';

afterEach(() => {
  cleanup();
  // 折叠态现在存在单例 store 里；测试之间必须清理，避免污染后续渲染的初始态。
  useUIStateStore.setState({ collapsedSubagentRunListBySession: {} });
  window.localStorage.clear();
});

describe('buildSubAgentRunItems 系统序号与默认命名', () => {
  function makeChildSession(sessionId: string, overrides: Partial<Session> = {}): Session {
    return {
      id: sessionId,
      createdAt: 1_700_000_000_000,
      state_status: 'idle',
      messages: [],
      ...overrides,
    };
  }

  function makeTask(sessionId: string, taskId: string): SessionTask {
    return {
      id: taskId,
      title: '',
      status: 'completed',
      blockedBy: [],
      completedSubtaskCount: 0,
      readySubtaskCount: 0,
      unmetDependencyCount: 0,
      subtaskCount: 0,
      depth: 0,
      priority: 'medium',
      tags: [],
      sessionId,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
  }

  it('序号按 createdAt 升序派生，无标题子代理默认命名为「子代理 N」', () => {
    const items = buildSubAgentRunItems(
      [
        makeChildSession('child-b', { createdAt: 1_700_000_010_000 }),
        makeChildSession('child-a', { createdAt: 1_700_000_000_000 }),
        makeChildSession('child-c', { createdAt: undefined }), // 无 createdAt：排在最后
      ],
      [makeTask('child-a', 'task-a'), makeTask('child-b', 'task-b')],
      null,
    );

    const byId = new Map(items.map((item) => [item.sessionId, item]));
    expect(byId.get('child-a')?.sequence).toBe(1);
    expect(byId.get('child-b')?.sequence).toBe(2);
    expect(byId.get('child-c')?.sequence).toBe(3);
    // 无标题 → 默认名带序号
    expect(byId.get('child-c')?.title).toBe('子代理 3');
  });

  it('当前会话不参与序号分配，其余子代理序号连续', () => {
    const items = buildSubAgentRunItems(
      [
        makeChildSession('parent', { createdAt: 1_700_000_000_000 }),
        makeChildSession('child-2', { createdAt: 1_700_000_010_000 }),
      ],
      [],
      'parent',
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.sessionId).toBe('child-2');
    expect(items[0]?.sequence).toBe(1);
  });
});

function makeItem(input: {
  sessionId: string;
  status: SubAgentRunItem['status'];
  title: string;
}): SubAgentRunItem {
  return {
    sessionId: input.sessionId,
    shortSessionId: input.sessionId.slice(0, 6),
    status: input.status,
    taskLabel: input.title,
    title: input.title,
    messageCount: 0,
  };
}

function makeShellRow(overrides: Partial<BackgroundTaskRow> = {}): BackgroundTaskRow {
  return {
    key: 'term-abcdef123456',
    kind: 'shell',
    state: 'running',
    title: 'npm run dev',
    command: 'npm run dev -- --host 0.0.0.0',
    terminalId: 'term-abcdef123456',
    startedAtMs: 1_790_000_000_000,
    ...overrides,
  };
}

describe('SubAgentRunList 停止按钮', () => {
  it('未提供 onStopSession 时不渲染停止按钮', () => {
    render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-1', status: 'running', title: '子任务一' })]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText('停止子代理 子任务一')).toBeNull();
  });

  it('仅为活跃项渲染停止按钮，终态项不渲染', () => {
    render(
      <SubAgentRunList
        items={[
          makeItem({ sessionId: 's-1', status: 'running', title: '运行中任务' }),
          makeItem({ sessionId: 's-2', status: 'paused', title: '等待中任务' }),
          makeItem({ sessionId: 's-3', status: 'completed', title: '已完成任务' }),
          makeItem({ sessionId: 's-4', status: 'cancelled', title: '已取消任务' }),
        ]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        onStopSession={vi.fn()}
      />,
    );

    expect(screen.getByLabelText('停止子代理 运行中任务')).toBeTruthy();
    expect(screen.getByLabelText('停止子代理 等待中任务')).toBeTruthy();
    expect(screen.queryByLabelText('停止子代理 已完成任务')).toBeNull();
    expect(screen.queryByLabelText('停止子代理 已取消任务')).toBeNull();
  });

  it('点击停止只触发 onStopSession，不触发行选中', () => {
    const onSelectSession = vi.fn();
    const onStopSession = vi.fn();
    render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-1', status: 'running', title: '子任务一' })]}
        selectedSessionId={null}
        onSelectSession={onSelectSession}
        onStopSession={onStopSession}
      />,
    );

    fireEvent.click(screen.getByLabelText('停止子代理 子任务一'));

    expect(onStopSession).toHaveBeenCalledTimes(1);
    expect(onStopSession).toHaveBeenCalledWith('s-1');
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it('stoppingSessionIds 命中时禁用并显示停止中', () => {
    render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-1', status: 'running', title: '子任务一' })]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        onStopSession={vi.fn()}
        stoppingSessionIds={new Set(['s-1'])}
      />,
    );

    const stopButton = screen.getByLabelText('停止子代理 子任务一');
    expect(stopButton.hasAttribute('disabled')).toBe(true);
    expect(stopButton.getAttribute('aria-busy')).toBe('true');
    expect(stopButton.textContent).toBe('停止中');
  });

  it('没有子代理时不渲染列表', () => {
    const { container } = render(
      <SubAgentRunList items={[]} selectedSessionId={null} onSelectSession={vi.fn()} />,
    );

    expect(container.innerHTML).toBe('');
  });
});

describe('SubAgentRunList 顶部让位', () => {
  it('容器从固定提问条下方起算，不与之重叠', () => {
    const { container } = render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-1', status: 'running', title: '运行中任务' })]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
      />,
    );

    const section = container.querySelector('section');
    // 固定提问条是 `left:0 right:0` + z-index 19 的顶部浮层，本列表 z-index 只有 10。
    // 写死 `top: 0` 会让表头（连同折叠按钮）被整块压住，且用户点不到。
    // 高度必须从 CSS 变量读：`34px` 在两处各写一遍迟早漂移。
    expect(section?.style.top).toBe('var(--chat-pinned-question-height, 34px)');
  });
});

describe('SubAgentRunList 折叠', () => {
  it('默认展开：开关标记 aria-expanded=true，卡片列表可见', () => {
    render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-1', status: 'running', title: '运行中任务' })]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
      />,
    );

    const toggle = screen.getByLabelText('折叠子代理列表');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const list = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(list?.style.display).toBe('flex');
    expect(screen.getByText('运行中任务')).toBeTruthy();
  });

  it('点击后收起为迷你胶囊：总数保留、运行中转脉冲点；再次点击恢复展开', () => {
    render(
      <SubAgentRunList
        items={[
          makeItem({ sessionId: 's-1', status: 'running', title: '运行中任务' }),
          makeItem({ sessionId: 's-2', status: 'completed', title: '已完成任务' }),
        ]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('折叠子代理列表'));

    const collapsedToggle = screen.getByLabelText('展开子代理列表');
    expect(collapsedToggle.getAttribute('aria-expanded')).toBe('false');

    const section = collapsedToggle.closest('section');
    expect(section?.style.bottom).toBe('auto');
    // 宽度收成内容宽（迷你胶囊），不再占满 200px 固定栏位。
    expect(section?.style.width).toBe('auto');

    const list = document.getElementById(collapsedToggle.getAttribute('aria-controls') ?? '');
    expect(list?.style.display).toBe('none');

    // 折叠不隐藏信息：总数徽标保留；运行中改以脉冲点提示（title 标注数量）；
    // 「子代理」文字标签让位给迷你形态。
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByTitle('1 个运行中')).toBeTruthy();
    expect(screen.queryByText('子代理')).toBeNull();
    expect(screen.queryByText('1 活跃')).toBeNull();

    fireEvent.click(collapsedToggle);

    const expandedToggle = screen.getByLabelText('折叠子代理列表');
    expect(expandedToggle.getAttribute('aria-expanded')).toBe('true');
    // 展开态同样 `bottom: auto`：高度由内容决定，不再拉满左栏整列（见下方回归用例）。
    expect(section?.style.bottom).toBe('auto');
    expect(section?.style.width).toBe('200px');
    expect(screen.getByText('1 活跃')).toBeTruthy();
    expect(
      document.getElementById(expandedToggle.getAttribute('aria-controls') ?? '')?.style.display,
    ).toBe('flex');
  });

  it('折叠状态按会话写入 uiState（随工作台快照同步）：重新挂载后保持折叠', () => {
    const items = [makeItem({ sessionId: 's-1', status: 'running', title: '运行中任务' })];
    const { unmount } = render(
      <SubAgentRunList
        items={items}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        sessionId="parent-a"
      />,
    );

    fireEvent.click(screen.getByLabelText('折叠子代理列表'));
    // 落进按会话分桶的 store（而非组件内 state / 裸 localStorage）——
    // 这是能随 `/settings/workspace-state` 同步到后端、换端后回灌的前提。
    expect(useUIStateStore.getState().collapsedSubagentRunListBySession['parent-a']).toBe(true);

    unmount();
    render(
      <SubAgentRunList
        items={items}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        sessionId="parent-a"
      />,
    );
    const collapsedToggle = screen.getByLabelText('展开子代理列表');
    expect(collapsedToggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(collapsedToggle);
    // 展开时删除桶键（等价于缺省展开），不留 `false` 垃圾记录。
    expect(
      useUIStateStore.getState().collapsedSubagentRunListBySession['parent-a'],
    ).toBeUndefined();
  });

  it('折叠态按会话隔离：A 会话收起不影响 B 会话', () => {
    const items = [makeItem({ sessionId: 's-1', status: 'completed', title: '已完成任务' })];

    const { unmount } = render(
      <SubAgentRunList
        items={items}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        sessionId="parent-a"
      />,
    );
    fireEvent.click(screen.getByLabelText('折叠子代理列表'));
    expect(screen.getByLabelText('展开子代理列表').getAttribute('aria-expanded')).toBe('false');
    unmount();

    render(
      <SubAgentRunList
        items={items}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        sessionId="parent-b"
      />,
    );
    expect(screen.getByLabelText('折叠子代理列表').getAttribute('aria-expanded')).toBe('true');
  });

  it('未传 sessionId 时落 __default__ 桶，不影响具体会话的折叠态', () => {
    const items = [makeItem({ sessionId: 's-1', status: 'completed', title: '已完成任务' })];

    render(<SubAgentRunList items={items} selectedSessionId={null} onSelectSession={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('折叠子代理列表'));

    const buckets = useUIStateStore.getState().collapsedSubagentRunListBySession;
    expect(buckets['__default__']).toBe(true);
    expect(buckets['parent-a']).toBeUndefined();
  });
});

describe('SubAgentRunList 后台命令分组', () => {
  it('不传 shellItems 时保持现状：无命令行、无分组标题、表头仍为「子代理」', () => {
    render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-1', status: 'running', title: '运行中任务' })]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        onStopSession={vi.fn()}
      />,
    );

    expect(screen.getByText('子代理')).toBeTruthy();
    expect(screen.getByText('1 活跃')).toBeTruthy();
    expect(screen.getByLabelText('折叠子代理列表')).toBeTruthy();
    expect(screen.queryAllByTestId('sub-agent-run-list-shell-item')).toHaveLength(0);
    expect(screen.queryAllByTestId('sub-agent-run-list-group-header')).toHaveLength(0);
  });

  it('仅有后台命令时渲染紧凑卡：command 单行 + 短 terminalId，单组不显示分组标题', () => {
    render(
      <SubAgentRunList
        items={[]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[makeShellRow()]}
        onPreviewShell={vi.fn()}
        onKillShell={vi.fn()}
      />,
    );

    // 单组时表头即组标题，不额外渲染分组标题。
    expect(screen.getByText('后台命令')).toBeTruthy();
    expect(screen.queryAllByTestId('sub-agent-run-list-group-header')).toHaveLength(0);
    // command 单行展示，全文在 title。
    expect(screen.getByText('npm run dev -- --host 0.0.0.0')).toBeTruthy();
    expect(screen.getByTitle('npm run dev -- --host 0.0.0.0')).toBeTruthy();
    // terminalId 只显示短号，全文在 title。
    expect(screen.getByText('term-abc')).toBeTruthy();
    expect(screen.getByTitle('term-abcdef123456')).toBeTruthy();
    // 状态以文本编码（状态点 aria-hidden）。
    expect(screen.getByText('运行中')).toBeTruthy();
    expect(screen.getByLabelText('折叠后台命令列表')).toBeTruthy();
  });

  it('未提供回调时不渲染对应操作按钮', () => {
    render(
      <SubAgentRunList
        items={[]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[makeShellRow()]}
      />,
    );

    expect(screen.queryByLabelText('查看后台命令 term-abcdef123456')).toBeNull();
    expect(screen.queryByLabelText('终止后台命令 term-abcdef123456')).toBeNull();
  });

  it('「查看」直接调用 onPreviewShell，不弹确认', () => {
    const onPreviewShell = vi.fn();
    const onKillShell = vi.fn();
    render(
      <SubAgentRunList
        items={[]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[makeShellRow()]}
        onPreviewShell={onPreviewShell}
        onKillShell={onKillShell}
      />,
    );

    fireEvent.click(screen.getByLabelText('查看后台命令 term-abcdef123456'));

    expect(onPreviewShell).toHaveBeenCalledTimes(1);
    expect(onPreviewShell).toHaveBeenCalledWith('term-abcdef123456');
    expect(onKillShell).not.toHaveBeenCalled();
    expect(screen.queryByTestId('background-task-confirm-kill')).toBeNull();
  });

  it('「终止」必须走共用确认弹窗：确认后调用 onKillShell，取消不调用', () => {
    const onKillShell = vi.fn();
    render(
      <SubAgentRunList
        items={[]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[makeShellRow()]}
        onPreviewShell={vi.fn()}
        onKillShell={onKillShell}
      />,
    );

    fireEvent.click(screen.getByLabelText('终止后台命令 term-abcdef123456'));

    // 共用弹窗（kill-shell 语义）：确认前不得触发回调。
    expect(screen.getByTestId('background-task-confirm-kill')).toBeTruthy();
    expect(screen.getByText('终止后台命令')).toBeTruthy();
    expect(onKillShell).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onKillShell).not.toHaveBeenCalled();
    expect(screen.queryByTestId('background-task-confirm-kill')).toBeNull();

    fireEvent.click(screen.getByLabelText('终止后台命令 term-abcdef123456'));
    fireEvent.click(screen.getByTestId('background-task-confirm-kill'));
    expect(onKillShell).toHaveBeenCalledTimes(1);
    expect(onKillShell).toHaveBeenCalledWith('term-abcdef123456');
    expect(screen.queryByTestId('background-task-confirm-kill')).toBeNull();
  });

  it('仅运行中命令渲染「终止」；pendingKillShellIds 命中时禁用并显示「终止中」', () => {
    const { unmount } = render(
      <SubAgentRunList
        items={[]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[
          makeShellRow({ key: 'term-run', terminalId: 'term-run-1', state: 'running' }),
          makeShellRow({ key: 'term-pending', terminalId: 'term-pending-1', state: 'pending' }),
          makeShellRow({ key: 'term-done', terminalId: 'term-done-1', state: 'succeeded' }),
          makeShellRow({ key: 'term-failed', terminalId: 'term-failed-1', state: 'failed' }),
        ]}
        onPreviewShell={vi.fn()}
        onKillShell={vi.fn()}
      />,
    );

    expect(screen.getByLabelText('终止后台命令 term-run-1')).toBeTruthy();
    expect(screen.queryByLabelText('终止后台命令 term-pending-1')).toBeNull();
    expect(screen.queryByLabelText('终止后台命令 term-done-1')).toBeNull();
    expect(screen.queryByLabelText('终止后台命令 term-failed-1')).toBeNull();
    // 终态行仍可查看。
    expect(screen.getByLabelText('查看后台命令 term-done-1')).toBeTruthy();

    unmount();

    render(
      <SubAgentRunList
        items={[]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[makeShellRow({ key: 'term-run', terminalId: 'term-run-1' })]}
        onPreviewShell={vi.fn()}
        onKillShell={vi.fn()}
        pendingKillShellIds={new Set(['term-run-1'])}
      />,
    );

    const killButton = screen.getByLabelText('终止后台命令 term-run-1');
    expect(killButton.hasAttribute('disabled')).toBe(true);
    expect(killButton.getAttribute('aria-busy')).toBe('true');
    expect(killButton.textContent).toBe('终止中');
  });

  it('两组共存时渲染带计数的分组标题，总数徽标含两组', () => {
    render(
      <SubAgentRunList
        items={[
          makeItem({ sessionId: 's-1', status: 'running', title: '子任务一' }),
          makeItem({ sessionId: 's-2', status: 'completed', title: '子任务二' }),
        ]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[makeShellRow()]}
        onPreviewShell={vi.fn()}
        onKillShell={vi.fn()}
      />,
    );

    expect(screen.getByText('后台任务')).toBeTruthy();
    expect(screen.getByText('子代理 2')).toBeTruthy();
    expect(screen.getByText('后台命令 1')).toBeTruthy();
    // 总数 = 子代理 2 + 命令 1。
    expect(screen.getByText('3')).toBeTruthy();
    // 子代理卡片的既有交互不受影响。
    expect(screen.getByText('子任务一')).toBeTruthy();
  });

  it('子代理与后台命令都为空时不渲染', () => {
    const { container } = render(
      <SubAgentRunList
        items={[]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[]}
        onPreviewShell={vi.fn()}
        onKillShell={vi.fn()}
      />,
    );

    expect(container.innerHTML).toBe('');
  });
});

describe('SubAgentRunList 折叠态后台计数', () => {
  it('折叠态显示「后台 N 运行中」（子代理活跃 + 运行中命令），总数含两组', () => {
    const { unmount } = render(
      <SubAgentRunList
        items={[
          makeItem({ sessionId: 's-1', status: 'running', title: '运行中任务' }),
          makeItem({ sessionId: 's-2', status: 'completed', title: '已完成任务' }),
        ]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[
          makeShellRow({ key: 'term-run', terminalId: 'term-run-1' }),
          makeShellRow({ key: 'term-done', terminalId: 'term-done-1', state: 'succeeded' }),
        ]}
        onPreviewShell={vi.fn()}
        onKillShell={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('折叠后台任务列表'));

    expect(screen.getByText('后台 2 运行中')).toBeTruthy();
    expect(screen.getByTitle('2 个运行中')).toBeTruthy();
    expect(screen.getByText('4')).toBeTruthy();
    expect(screen.queryByText('2 活跃')).toBeNull();

    unmount();

    // 换一个会话桶：折叠态按会话隔离，第二段从默认展开态开始（无需清 store）。
    render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-3', status: 'completed', title: '已完成任务' })]}
        sessionId="parent-other"
        selectedSessionId={null}
        onSelectSession={vi.fn()}
        shellItems={[
          makeShellRow({ key: 'term-done', terminalId: 'term-done-1', state: 'succeeded' }),
        ]}
        onPreviewShell={vi.fn()}
        onKillShell={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('折叠后台任务列表'));

    // 无活跃项：不显示「N 运行中」，只保留总数徽标。
    expect(screen.queryByText('后台 0 运行中')).toBeNull();
    expect(screen.queryByTitle(/个运行中/)).toBeNull();
    expect(screen.getByText('2')).toBeTruthy();
  });
});

describe('SubAgentRunList 展开态不占满左栏（消息区始终可滚）', () => {
  it('展开态高度由内容决定：bottom=auto + maxHeight 封顶 + 自身 overflowY 兜底', () => {
    const { container } = render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-1', status: 'running', title: '运行中任务' })]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
      />,
    );

    const section = container.querySelector('section');
    // 回归：展开态曾是 `bottom: 0`，浮层以 200px 宽占满左栏**整列高度**并吃掉滚轮。
    // 滚动衔接只沿祖先链上溯，消息滚动区是它的兄弟节点，永远收不到这次滚轮 ——
    // 表现为「子代理列表一展开，消息就读不动，收起才能滚」。高度必须回到内容驱动。
    expect(section?.style.bottom).toBe('auto');
    // 长列表仍要能在浮层内部滚动：maxHeight 取「可用高度的 70%」与
    // 「列高 − 顶部让位 − 上下 padding」的较小值，配合 overflowY: auto。
    expect(section?.style.maxHeight).toContain('min(70%');
    expect(section?.style.maxHeight).toContain('--chat-pinned-question-height');
    expect(section?.style.overflowY).toBe('auto');
  });

  it('折叠态不设 maxHeight（迷你胶囊只占表头那一小块）', () => {
    render(
      <SubAgentRunList
        items={[makeItem({ sessionId: 's-1', status: 'completed', title: '已完成任务' })]}
        selectedSessionId={null}
        onSelectSession={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('折叠子代理列表'));

    const section = screen.getByLabelText('展开子代理列表').closest('section');
    expect(section?.style.bottom).toBe('auto');
    expect(section?.style.maxHeight).toBe('');
    expect(section?.style.overflowY).toBe('visible');
  });
});
