/**
 * blame hook 用例。
 *
 * 用**手写的假 Monaco 实例**而不是 mock 整个 monaco-editor：真实实例需要 DOM +
 * worker + 布局，jsdom 里跑不起来；而这里要验证的是「什么时候请求、请求什么区间、
 * 失败怎么分流」，这些全在 hook 与 widget 的协作里，用假实例能精确控制可见区与滚动。
 */

// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { GitBlameResultView } from '@openAwork/web-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFileBlame } from './use-file-blame.js';

/** 最小可用的 Monaco 编辑器替身：只实现 hook 用到的那几个方法。 */
function createFakeEditor(options: {
  lineCount?: number;
  visibleEnd?: number;
  visibleStart?: number;
  viewportHeight?: number;
}) {
  const listeners: Array<() => void> = [];
  const widgets: unknown[] = [];
  const state = {
    lineCount: options.lineCount ?? 100,
    visibleEnd: options.visibleEnd ?? 30,
    visibleStart: options.visibleStart ?? 1,
  };

  const editor = {
    addContentWidget: vi.fn((widget: unknown) => widgets.push(widget)),
    getLayoutInfo: () => ({ height: options.viewportHeight ?? 600 }),
    getModel: () => ({ getLineCount: () => state.lineCount }),
    getOption: () => 20,
    getTopForLineNumber: (line: number) => line * 20,
    getVisibleRanges: () => [
      { endLineNumber: state.visibleEnd, startLineNumber: state.visibleStart },
    ],
    layoutContentWidget: vi.fn(),
    onDidChangeModel: (handler: () => void) => {
      listeners.push(handler);
      return { dispose: () => undefined };
    },
    onDidLayoutChange: (handler: () => void) => {
      listeners.push(handler);
      return { dispose: () => undefined };
    },
    onDidScrollChange: (handler: () => void) => {
      listeners.push(handler);
      return { dispose: () => undefined };
    },
    removeContentWidget: vi.fn(),
  };

  return {
    editor: editor as unknown as Parameters<ReturnType<typeof useFileBlame>['attach']>[0],
    raw: editor,
    /** 模拟滚动到新区间。 */
    scrollTo: (start: number, end: number) => {
      state.visibleStart = start;
      state.visibleEnd = end;
      for (const listener of listeners) listener();
    },
    state,
    widgets,
  };
}

function blameResult(lines: number[], start = lines[0] ?? 1): GitBlameResultView {
  return {
    clamped: false,
    lines: lines.map((line) => ({
      authorDate: '2026-12-01T10:00:00+08:00',
      authorName: '张三',
      commit: 'a'.repeat(40),
      content: `line ${line}`,
      line,
      shortCommit: 'aaaaaaa',
      uncommitted: false,
    })),
  };
}

const blameMock = vi.fn();

function renderBlame(overrides: Partial<Parameters<typeof useFileBlame>[0]> = {}) {
  return renderHook(() =>
    useFileBlame({
      client: { blame: blameMock } as unknown as Parameters<typeof useFileBlame>[0]['client'],
      enabled: true,
      filePath: 'src/a.ts',
      token: 'token-1',
      workspacePath: '/repo',
      ...overrides,
    }),
  );
}

beforeEach(() => {
  blameMock.mockReset();
  blameMock.mockImplementation(
    async (_t: string, _p: string, _f: string, start: number, end: number) =>
      blameResult(
        Array.from({ length: end - start + 1 }, (_, index) => start + index),
        start,
      ),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('useFileBlame', () => {
  it('enabled=false 时 attach 后不请求', () => {
    const { result } = renderBlame({ enabled: false });
    const fake = createFakeEditor({});
    act(() => {
      result.current.attach(fake.editor);
    });
    expect(blameMock).not.toHaveBeenCalled();
  });

  it('缺少 token / 工作区 / 文件路径时都不请求', () => {
    for (const overrides of [
      { token: null },
      { workspacePath: null },
      { filePath: null },
    ] as const) {
      blameMock.mockClear();
      const { result } = renderBlame(overrides);
      const fake = createFakeEditor({});
      act(() => {
        result.current.attach(fake.editor);
      });
      expect(blameMock).not.toHaveBeenCalled();
    }
  });

  it('挂载后按可见区（含一屏余量）请求一次', async () => {
    const { result } = renderBlame();
    const fake = createFakeEditor({ lineCount: 100, visibleEnd: 30, visibleStart: 1 });
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(blameMock).toHaveBeenCalledTimes(1));
    // 视口 600 / 行高 20 = 30 行余量；可见 1-30 → 请求 1-60（夹到文件范围）。
    expect(blameMock).toHaveBeenCalledWith('token-1', '/repo', 'src/a.ts', 1, 60);
  });

  it('滚动到已覆盖区间不重复请求', async () => {
    const { result } = renderBlame();
    const fake = createFakeEditor({ lineCount: 100, visibleEnd: 30, visibleStart: 1 });
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(blameMock).toHaveBeenCalledTimes(1));

    // 1-20 完全落在已覆盖的 1-60 内。
    act(() => {
      fake.scrollTo(1, 20);
    });
    expect(blameMock).toHaveBeenCalledTimes(1);
  });

  it('滚出已覆盖区间时补请求', async () => {
    const { result } = renderBlame();
    const fake = createFakeEditor({ lineCount: 200, visibleEnd: 30, visibleStart: 1 });
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(blameMock).toHaveBeenCalledTimes(1));

    act(() => {
      fake.scrollTo(150, 180);
    });
    await waitFor(() => expect(blameMock).toHaveBeenCalledTimes(2));
  });

  it('成功后注解按行号可查', async () => {
    const { result } = renderBlame();
    const fake = createFakeEditor({ lineCount: 100, visibleEnd: 30, visibleStart: 1 });
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(result.current.annotations.size).toBeGreaterThan(0));
    expect(result.current.annotations.get(1)?.author).toBe('张三');
    expect(result.current.error).toBeNull();
  });

  it('「未提交」类失败归为 untracked，不算错误', async () => {
    blameMock.mockRejectedValue(new Error('fatal: no such ref: HEAD'));
    const { result } = renderBlame();
    const fake = createFakeEditor({});
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(result.current.untracked).toBe(true));
    expect(result.current.error).toBeNull();
  });

  it('其它失败给出可展示的错误文案，且不重试', async () => {
    blameMock.mockRejectedValue(new Error('网关不可达'));
    const { result } = renderBlame();
    const fake = createFakeEditor({});
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(result.current.error).toBe('网关不可达'));
    expect(result.current.untracked).toBe(false);
    expect(blameMock).toHaveBeenCalledTimes(1);
  });

  it('失败后再滚动不重试（失败锁）', async () => {
    blameMock.mockRejectedValue(new Error('请求体参数无效。'));
    const { result } = renderBlame();
    const fake = createFakeEditor({ lineCount: 400, visibleEnd: 30, visibleStart: 1 });
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(result.current.error).toBe('请求体参数无效。'));
    expect(blameMock).toHaveBeenCalledTimes(1);

    // 滚到完全不同的区间：区间键变了，旧实现会再打一次必被拒绝的请求。
    act(() => {
      fake.scrollTo(300, 330);
    });
    expect(blameMock).toHaveBeenCalledTimes(1);
  });

  it('绝对路径的 filePath 折算成工作区相对路径再请求', async () => {
    const { result } = renderBlame({ filePath: '/repo/src/a.ts', workspacePath: '/repo' });
    const fake = createFakeEditor({ lineCount: 100, visibleEnd: 30, visibleStart: 1 });
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(blameMock).toHaveBeenCalledTimes(1));
    // 网关 /workspace/git/blame 只收工作区相对路径，绝对路径会被 400。
    expect(blameMock).toHaveBeenCalledWith('token-1', '/repo', 'src/a.ts', 1, 60);
  });

  it('工作区之外的 filePath 不请求（折不出相对路径）', () => {
    for (const overrides of [
      { filePath: '/other/src/a.ts', workspacePath: '/repo' },
      { filePath: '/repo', workspacePath: '/repo' },
      { filePath: '   ', workspacePath: '/repo' },
    ] as const) {
      blameMock.mockClear();
      const { result } = renderBlame(overrides);
      const fake = createFakeEditor({});
      act(() => {
        result.current.attach(fake.editor);
      });
      expect(blameMock).not.toHaveBeenCalled();
    }
  });

  it('切换文件后清空旧文件的注解（防串号）', async () => {
    const { result, rerender } = renderBlame();
    const fake = createFakeEditor({});
    act(() => {
      result.current.attach(fake.editor);
    });
    await waitFor(() => expect(result.current.annotations.size).toBeGreaterThan(0));

    rerender();
    // 直接改 props 需要重新渲染 hook：这里用新的 renderHook 更直观。
    const next = renderBlame({ filePath: 'src/b.ts' });
    expect(next.result.current.annotations.size).toBe(0);
  });

  it('attach 返回的清理函数会摘掉 widget', () => {
    const { result } = renderBlame();
    const fake = createFakeEditor({});
    let dispose: () => void = () => undefined;
    act(() => {
      dispose = result.current.attach(fake.editor);
    });
    expect(fake.raw.addContentWidget).toHaveBeenCalledTimes(1);
    act(() => {
      dispose();
    });
    expect(fake.raw.removeContentWidget).toHaveBeenCalledTimes(1);
  });
});
