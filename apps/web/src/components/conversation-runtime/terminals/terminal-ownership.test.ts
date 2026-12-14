import { describe, expect, it } from 'vitest';
import {
  compareTerminalDisplayPriority,
  isTerminalProducing,
  isUserTerminal,
  type TerminalDisplayOrderLike,
} from './terminal-ownership.js';

interface TestTerminal extends TerminalDisplayOrderLike {
  readonly id: string;
}

function makeTerminal(id: string, overrides: Partial<TerminalDisplayOrderLike> = {}): TestTerminal {
  return {
    id,
    toolName: 'bash',
    startedAtMs: 1_000,
    status: 'idle',
    ...overrides,
  };
}

/** 按 tab 条的显示比较器排序后取 id 序列。 */
function orderOf(terminals: readonly TestTerminal[]): string[] {
  return [...terminals].sort(compareTerminalDisplayPriority).map((terminal) => terminal.id);
}

describe('compareTerminalDisplayPriority', () => {
  it('固定项置顶——即使它是最旧的', () => {
    const terminals = [
      makeTerminal('fresh', { startedAtMs: 9_000 }),
      makeTerminal('pinned-old', { startedAtMs: 1, pinned: true }),
    ];

    expect(orderOf(terminals)).toEqual(['pinned-old', 'fresh']);
  });

  it('用户终端排在 agent 终端之前', () => {
    const terminals = [
      makeTerminal('agent-new', { startedAtMs: 9_000 }),
      makeTerminal('mine-old', { startedAtMs: 1, source: 'user', toolName: 'quick_terminal' }),
    ];

    expect(orderOf(terminals)).toEqual(['mine-old', 'agent-new']);
  });

  it('同归属组内正在产出的排前面（active 优先于纯时间）', () => {
    const terminals = [
      makeTerminal('idle-fresh', { startedAtMs: 9_000 }),
      makeTerminal('running-old', { startedAtMs: 1, status: 'running' }),
    ];

    expect(orderOf(terminals)).toEqual(['running-old', 'idle-fresh']);
  });

  it('产出优先级不越过归属分组：agent 的运行中终端仍排在用户终端之后', () => {
    const terminals = [
      makeTerminal('agent-running', { startedAtMs: 9_000, status: 'running' }),
      makeTerminal('mine-idle', { startedAtMs: 1, source: 'user', toolName: 'quick_terminal' }),
    ];

    expect(orderOf(terminals)).toEqual(['mine-idle', 'agent-running']);
  });

  it('同档内按创建时间正序（旧 → 新，新 tab 加在右侧）', () => {
    const terminals = [
      makeTerminal('c', { startedAtMs: 300 }),
      makeTerminal('a', { startedAtMs: 100 }),
      makeTerminal('b', { startedAtMs: 200 }),
    ];

    expect(orderOf(terminals)).toEqual(['a', 'b', 'c']);
  });

  it('已结束的终端不会因为状态被提前，只在同档内按时间', () => {
    const terminals = [
      makeTerminal('exited-old', { startedAtMs: 100, status: 'exited' }),
      makeTerminal('idle-mid', { startedAtMs: 200, status: 'idle' }),
      makeTerminal('exited-new', { startedAtMs: 300, status: 'exited' }),
    ];

    expect(orderOf(terminals)).toEqual(['exited-old', 'idle-mid', 'exited-new']);
  });
});

describe('isTerminalProducing', () => {
  it('只有 running 算「正在产出」', () => {
    expect(isTerminalProducing({ status: 'running' })).toBe(true);
    // tmux-spawned 只是远端会话存在，没有本地输出流。
    expect(isTerminalProducing({ status: 'tmux-spawned' })).toBe(false);
    expect(isTerminalProducing({ status: 'idle' })).toBe(false);
    expect(isTerminalProducing({ status: 'exited' })).toBe(false);
  });
});

describe('isUserTerminal', () => {
  it('有 source 时以网关下发值为准', () => {
    expect(isUserTerminal({ source: 'user', toolName: 'bash' })).toBe(true);
    expect(isUserTerminal({ source: 'agent', toolName: 'quick_terminal', persistent: true })).toBe(
      false,
    );
  });

  it('旧网关缺 source 时只认「常驻 + quick_terminal」', () => {
    expect(isUserTerminal({ toolName: 'quick_terminal', persistent: true })).toBe(true);
    // agent 的一次性 bash 不写 persistent，不能被误判成「我的终端」。
    expect(isUserTerminal({ toolName: 'bash' })).toBe(false);
    expect(isUserTerminal({ toolName: 'bash', persistent: true })).toBe(false);
  });
});
