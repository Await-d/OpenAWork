// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDisplayPreferencesStore } from '../../../../stores/settings/display-preferences.js';
import { RunCodeToolCallCard } from './run-code-tool-call-card.js';

vi.mock('@openAwork/shared-ui', () => ({
  resolveToolVisualStatus: ({ isError, status }: { isError?: boolean; status?: string }) =>
    isError ? 'failed' : status === 'completed' ? 'completed' : 'running',
}));

vi.mock('../display/tool-icon.js', () => ({
  ToolIcon: () => <span data-testid="tool-icon" />,
}));

vi.mock('../shared/tool-approval-actions.js', () => ({
  ToolApprovalActions: () => null,
}));

describe('RunCodeToolCallCard', () => {
  beforeEach(() => {
    useDisplayPreferencesStore.setState({ toolCallsExpandedByDefault: false });
  });

  afterEach(() => {
    cleanup();
    useDisplayPreferencesStore.setState({ toolCallsExpandedByDefault: false });
  });

  const completedOutput = {
    ok: true,
    result: { count: 2, sample: ['a.ts', 'b.ts'] },
    logs: ['[log] 扫描完成'],
    calls: [
      { tool: 'glob', status: 'completed', isError: false, preview: 'a.ts', durationMs: 12 },
      { tool: 'grep', status: 'completed', isError: false, preview: 'hit', durationMs: 8 },
    ],
    totalCalls: 2,
    degradedCalls: 0,
  };

  it('结论常驻可见，无需展开详情', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={completedOutput}
        status="completed"
      />,
    );

    // 结论区默认就在 DOM 里 —— 这是这张卡存在的理由。
    expect(screen.getByText('结论')).toBeTruthy();
    expect(screen.getByText(/"count": 2/)).toBeTruthy();
    // 代码与子调用默认折叠。
    expect(screen.queryByText('return 1;')).toBeNull();
    expect(screen.queryByText('glob')).toBeNull();
  });

  it('头部显示调用次数与失败数', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{
          ...completedOutput,
          calls: [
            { tool: 'read', status: 'error', isError: true, preview: 'boom', durationMs: 5 },
            { tool: 'glob', status: 'completed', isError: false, preview: 'a', durationMs: 3 },
          ],
        }}
        status="completed"
      />,
    );

    expect(screen.getByText('2 次调用 · 1 失败')).toBeTruthy();
  });

  it('展开详情后能看到代码、日志与子调用', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'const x = await tools.glob({ pattern: "*" });' }}
        output={completedOutput}
        status="completed"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));

    expect(screen.getByText(/tools\.glob/)).toBeTruthy();
    expect(screen.getByText(/扫描完成/)).toBeTruthy();
    expect(screen.getByText('glob')).toBeTruthy();
    expect(screen.getByText('grep')).toBeTruthy();
  });

  it('降级调用有显式提示，不静默', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{ ...completedOutput, degradedCalls: 2 }}
        status="completed"
      />,
    );

    expect(screen.getByText(/有 2 次调用因审批重放未重新执行/)).toBeTruthy();
  });

  it('输出解析失败时降级显示原始文本，而不是整卡不渲染', () => {
    render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output="{not-json" status="completed" />,
    );

    expect(screen.getByText('原始输出')).toBeTruthy();
    expect(screen.getByText('{not-json')).toBeTruthy();
  });

  it('执行失败时结论区标记失败态', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'throw new Error("x")' }}
        output={{ ok: false, result: { error: 'boom' }, logs: [], calls: [], degradedCalls: 0 }}
        status="completed"
      />,
    );

    expect(screen.getByText('结论（执行失败）')).toBeTruthy();
    expect(screen.getByText(/"error": "boom"/)).toBeTruthy();
  });

  /**
   * 执行期间还没有 `output`，实时行只能来自 `tool_progress` 注入的
   * `input._batchProgress`。不读它，用户在整个执行期间只看得到「执行中…」——
   * 而网关明明在发进度。
   */
  it('执行中从 _batchProgress 渲染实时子调用行，直接摊开不折叠', () => {
    render(
      <RunCodeToolCallCard
        input={{
          code: 'await tools.glob({ pattern: "*" });',
          _batchProgress: {
            subTools: [
              { index: 0, tool: 'glob', status: 'running' },
              { index: 1, tool: 'grep', status: 'completed', output: 'hit', durationMs: 4 },
            ],
          },
        }}
        status="running"
      />,
    );

    expect(screen.getByText('glob')).toBeTruthy();
    expect(screen.getByText('grep')).toBeTruthy();
    expect(screen.getByText('hit')).toBeTruthy();
    expect(screen.getByText('2 次调用')).toBeTruthy();
  });

  /** 落库结果优先：否则同一批子调用会被渲染两遍（实时 + 历史）。 */
  it('有 output.calls 时以落库结果为准，不混入实时行', () => {
    render(
      <RunCodeToolCallCard
        input={{
          code: 'return 1;',
          _batchProgress: { subTools: [{ index: 0, tool: 'live-only', status: 'running' }] },
        }}
        output={completedOutput}
        status="completed"
      />,
    );

    expect(screen.queryByText('live-only')).toBeNull();
  });

  /** 纯计算没有子调用，耗时只能取工具级 `durationMs`，否则永远显示不出来。 */
  it('无子调用时用工具级 durationMs 兜底显示耗时', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{ ok: true, result: 1, logs: [], calls: [], degradedCalls: 0 }}
        status="completed"
        durationMs={1500}
      />,
    );

    const elapsed = container.querySelector('.tool-call-run-code-elapsed');
    expect(elapsed).not.toBeNull();
    expect((elapsed?.textContent ?? '').length).toBeGreaterThan(0);
  });
});
