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
});
