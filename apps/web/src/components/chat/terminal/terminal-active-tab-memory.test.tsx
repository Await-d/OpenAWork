// @vitest-environment jsdom
/**
 * 终端面板的「记忆」契约回归。
 *
 * 两个现场缺陷的锁：
 *
 * ① **上次激活的 tab 按会话记忆**。旧实现把激活 id 存在 workspace 桶里，而终端 id
 *    是会话级的 —— 切到同目录的另一个会话时 `visibleTerminals` 里没有那个 id，回落成
 *    「最新那个」，回落值随即被写回持久化，原会话的选择永久丢失。这里锁三件事：
 *    按会话恢复、回落值不写回、关闭被选中的终端时清掉该会话的记录。
 *
 * ② **关闭已结束的终端必须真的让它消失**。已结束的行（`exited` / `stale` / …）刻意
 *    保留在 tab 条上供原地重启，因此对它们来说「关闭」= 删记录（`DELETE`）而不是
 *    `/close`；走错接口会让行留在保留集合里，下一轮 reload 又渲染回来。
 *
 * 终端视图与网关客户端都换成替身 —— 这里验证的是面板的接线与控制流。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SessionTerminalView } from '../../conversation-runtime/terminals/terminals-api.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';

const api = vi.hoisted(() => ({
  createSessionTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  deleteSessionTerminal: vi.fn(),
  writeTerminalStdin: vi.fn(),
  killSessionTerminal: vi.fn(),
  restartSessionTerminal: vi.fn(),
}));

vi.mock('../../conversation-runtime/terminals/terminals-api.js', () => ({
  createSessionTerminal: api.createSessionTerminal,
  closeTerminal: api.closeTerminal,
  deleteSessionTerminal: api.deleteSessionTerminal,
  writeTerminalStdin: api.writeTerminalStdin,
  killSessionTerminal: api.killSessionTerminal,
  restartSessionTerminal: api.restartSessionTerminal,
}));

vi.mock('./InteractiveTerminalView.js', () => ({
  InteractiveTerminalView: (props: { terminal: SessionTerminalView }) => (
    <div data-testid="terminal-view" data-terminal-id={props.terminal.terminalId} />
  ),
}));

const portsClient = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createListeningPortsClient: () => ({ list: portsClient.list }),
  };
});

const { QuickTerminalPanel } = await import('./QuickTerminalPanel.js');

const WORKSPACE = '/workspace';

function makeTerminal(overrides: Partial<SessionTerminalView> = {}): SessionTerminalView {
  return {
    terminalId: 'terminal-1',
    sessionId: 'session-1',
    toolName: 'quick_terminal',
    kind: 'foreground',
    command: 'bash',
    cwd: WORKSPACE,
    status: 'running',
    startedAtMs: 1_700_000_000_000,
    lastActivityMs: 1_700_000_000_500,
    outputBytesTotal: 0,
    outputTail: '',
    ...overrides,
  };
}

function renderPanel(terminals: SessionTerminalView[], overrides: Record<string, unknown> = {}) {
  const onReload = vi.fn();
  const view = render(
    <QuickTerminalPanel
      open
      onRequestClose={vi.fn()}
      workspacePath={WORKSPACE}
      gatewayUrl="https://gateway.test"
      token="token-1"
      sessionId="session-1"
      terminals={terminals}
      loading={false}
      onReload={onReload}
      onRenameTerminal={vi.fn(async () => undefined)}
      onDismissTerminal={vi.fn()}
      {...overrides}
    />,
  );
  return { onReload, view };
}

/** 当前渲染出来的终端内容（隐式单 pane 下只有一个）。 */
function renderedTerminalId(): string | null {
  return screen.queryByTestId('terminal-view')?.getAttribute('data-terminal-id') ?? null;
}

/** tab 条上的终端 id（DOM 序即可见序）。 */
function tabIds(): string[] {
  return Array.from(
    screen.getByTestId('terminal-tab-strip').querySelectorAll('[data-terminal-id]'),
  ).map((element) => element.getAttribute('data-terminal-id') ?? '');
}

/** 点击某个 tab（切到该终端）。 */
function clickTab(terminalId: string): void {
  const tab = screen
    .getByTestId('terminal-tab-strip')
    .querySelector(`[data-terminal-id="${terminalId}"]`);
  if (tab === null) throw new Error(`找不到 tab: ${terminalId}`);
  fireEvent.click(tab);
}

/** 点某个 tab 上的关闭 ×。 */
function clickTabClose(terminalId: string): void {
  const tab = screen
    .getByTestId('terminal-tab-strip')
    .querySelector(`[data-terminal-id="${terminalId}"]`);
  if (tab === null) throw new Error(`找不到 tab: ${terminalId}`);
  const close = tab.querySelector('button[aria-label*="关闭"]');
  if (close === null) throw new Error(`tab ${terminalId} 上没有关闭按钮`);
  fireEvent.click(close);
}

beforeEach(() => {
  vi.clearAllMocks();
  api.closeTerminal.mockResolvedValue({ ok: true });
  api.deleteSessionTerminal.mockResolvedValue({ deleted: true });
  portsClient.list.mockResolvedValue({
    ports: [],
    strategy: null,
    reason: '测试替身：当前环境不支持端口枚举。',
    collectedAtMs: 1_700_000_000_000,
  });
  useUIStateStore.setState({
    lastChatPath: '/chat/session-a',
    quickTerminalActiveIdBySession: {},
    terminalLayoutBySession: {},
    terminalPanelMaximized: false,
  });
});

afterEach(() => {
  cleanup();
  useUIStateStore.setState({
    lastChatPath: null,
    quickTerminalActiveIdBySession: {},
    terminalLayoutBySession: {},
    terminalPanelMaximized: false,
  });
});

describe('激活 tab 按会话记忆', () => {
  it('会话 A 点选 T2 → 切到 B → 切回 A 仍是 T2', async () => {
    const aTerminals = [
      makeTerminal({ terminalId: 'a-1', startedAtMs: 1_000 }),
      makeTerminal({ terminalId: 'a-2', startedAtMs: 2_000 }),
    ];
    const bTerminals = [
      makeTerminal({ terminalId: 'b-1', startedAtMs: 3_000 }),
      makeTerminal({ terminalId: 'b-2', startedAtMs: 4_000 }),
    ];

    const { view } = renderPanel(aTerminals);
    // 默认激活最新那个。
    expect(renderedTerminalId()).toBe('a-2');

    clickTab('a-1');
    await waitFor(() => {
      expect(useUIStateStore.getState().quickTerminalActiveIdBySession['/chat/session-a']).toBe(
        'a-1',
      );
    });

    // 切到会话 B：B 有自己的桶，读到的是 B 自己的选择（没有 → 回落最新）。
    useUIStateStore.setState({ lastChatPath: '/chat/session-b' });
    view.rerender(
      <QuickTerminalPanel
        open
        onRequestClose={vi.fn()}
        workspacePath={WORKSPACE}
        gatewayUrl="https://gateway.test"
        token="token-1"
        sessionId="session-2"
        terminals={bTerminals}
        loading={false}
        onReload={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(renderedTerminalId()).toBe('b-2');
    });
    // B 的回落**不得**写进 A 的桶，也不得凭空给 B 建一条记录。
    expect(useUIStateStore.getState().quickTerminalActiveIdBySession).toEqual({
      '/chat/session-a': 'a-1',
    });

    // 切回 A：记忆仍在，激活 a-1 而不是最新那个 a-2。
    useUIStateStore.setState({ lastChatPath: '/chat/session-a' });
    view.rerender(
      <QuickTerminalPanel
        open
        onRequestClose={vi.fn()}
        workspacePath={WORKSPACE}
        gatewayUrl="https://gateway.test"
        token="token-1"
        sessionId="session-1"
        terminals={aTerminals}
        loading={false}
        onReload={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(renderedTerminalId()).toBe('a-1');
    });
  });

  it('没有用户选择时持久化桶保持为空（回落值不写回）', async () => {
    renderPanel([
      makeTerminal({ terminalId: 't-1', startedAtMs: 1_000 }),
      makeTerminal({ terminalId: 't-2', startedAtMs: 2_000 }),
    ]);

    await waitFor(() => {
      expect(renderedTerminalId()).toBe('t-2');
    });

    // 回落只影响渲染，不产生持久化记录 —— 否则切会话时会把回落值当成用户选择存下来。
    expect(useUIStateStore.getState().quickTerminalActiveIdBySession).toEqual({});
  });

  it('关闭被选中的终端会清掉该会话的记录', async () => {
    useUIStateStore.setState({
      quickTerminalActiveIdBySession: { '/chat/session-a': 't-1' },
    });
    renderPanel([
      makeTerminal({ terminalId: 't-1', startedAtMs: 1_000 }),
      makeTerminal({ terminalId: 't-2', startedAtMs: 2_000 }),
    ]);
    await waitFor(() => {
      expect(renderedTerminalId()).toBe('t-1');
    });

    clickTabClose('t-1');

    await waitFor(() => {
      expect(useUIStateStore.getState().quickTerminalActiveIdBySession).toEqual({});
    });
  });
});

describe('关闭终端的接口分流', () => {
  it('已结束的终端走 DELETE（删记录），不走 /close', async () => {
    renderPanel([makeTerminal({ terminalId: 't-1', status: 'exited' })]);

    clickTabClose('t-1');

    await waitFor(() => {
      expect(api.deleteSessionTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ terminalId: 't-1' }),
      );
    });
    // `/close` 对已结束的行不改状态，走它会让条目在下一轮 reload 里复活。
    expect(api.closeTerminal).not.toHaveBeenCalled();
  });

  it('活终端走 /close，不走 DELETE', async () => {
    renderPanel([makeTerminal({ terminalId: 't-1', status: 'running' })]);

    clickTabClose('t-1');

    await waitFor(() => {
      expect(api.closeTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ terminalId: 't-1' }),
      );
    });
    expect(api.deleteSessionTerminal).not.toHaveBeenCalled();
  });

  it('关闭失败时保留条目并报错（不静默吞掉）', async () => {
    api.closeTerminal.mockRejectedValue(new Error('网关拒绝关闭'));
    renderPanel([
      makeTerminal({ terminalId: 't-1', startedAtMs: 1_000 }),
      makeTerminal({ terminalId: 't-2', startedAtMs: 2_000 }),
    ]);

    clickTabClose('t-1');

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('网关拒绝关闭');
    });
    // 失败项不从 tab 条消失 —— 它仍在服务端存在，画面上不该假装已关闭。
    expect(tabIds()).toEqual(['t-1', 't-2']);
  });
});
