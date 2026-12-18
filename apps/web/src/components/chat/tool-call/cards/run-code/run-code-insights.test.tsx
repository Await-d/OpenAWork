// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDisplayPreferencesStore } from '../../../../../stores/settings/display-preferences.js';
import { useAuthStore } from '../../../../../stores/auth/auth.js';
import { RunCodeToolCallCard } from '../run-code-tool-call-card.js';

/**
 * 子调用列表的**组织能力**与**执行概览**。
 *
 * 与 `run-code-tool-call-card.test.tsx` 的分工：那个文件守既有契约（结论常驻、
 * 截断提示、全文取回）；`card-enhancements.test.tsx` 守折叠态 / 执行中形态 /
 * 结论形态分流；这里守本次新增的三件事——概览 chips、工具聚合筛选、长列表分页。
 *
 * 这些行为都属于「101 行子调用时还能不能用」：找不到失败项、看不出构成、
 * 要滚很久，是平铺列表的三个真实问题。
 */

vi.mock('@openAwork/shared-ui', () => ({
  resolveToolVisualStatus: ({ isError, status }: { isError?: boolean; status?: string }) =>
    isError ? 'failed' : status === 'completed' ? 'completed' : 'running',
  // `path-display` 反向依赖 `App.tsx`，而 App 会经 UnlockOverlay 加载
  // `settings-page-helpers`（模块求值时就调 `getProviderUiList()`）。渲染
  // `FilePathListPreview` 的测试都得补这一项，否则整份 mock 会缺导出。
  getProviderUiList: () => [],
}));

vi.mock('../../display/tool-icon.js', () => ({
  ToolIcon: () => <span data-testid="tool-icon" />,
}));

vi.mock('../../shared/tool-approval-actions.js', () => ({
  ToolApprovalActions: () => null,
}));

vi.mock('@openAwork/web-client', () => ({
  createSubCallOutputClient: () => ({ read: vi.fn(async () => null) }),
}));

beforeEach(() => {
  useDisplayPreferencesStore.setState({
    toolCallsExpandedByDefault: true,
    toolExpandedOverrides: {
      bash: false,
      fileEdit: true,
      fileRead: false,
      mcp: false,
      skill: false,
      web: false,
      batch: false,
      other: true,
    },
  });
  useAuthStore.setState({ accessToken: 'test-token', gatewayUrl: 'http://gateway' });
});

afterEach(() => {
  cleanup();
  useDisplayPreferencesStore.setState({
    toolCallsExpandedByDefault: false,
    toolExpandedOverrides: {
      bash: false,
      fileEdit: true,
      fileRead: false,
      mcp: false,
      skill: false,
      web: false,
      batch: false,
      other: false,
    },
  });
});

/** 打开「详情」（子调用列表在折叠区里）。与偏好无关：开着的直接用。 */
function openDetails() {
  const collapsed = screen.queryByRole('button', { name: /展开详情/ });
  if (collapsed) fireEvent.click(collapsed);
}

describe('执行概览', () => {
  it('按读/写/命令归类计数，并单独标出失败数', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{
          ok: true,
          result: 'done',
          calls: [
            { tool: 'glob', status: 'completed', preview: 'a' },
            { tool: 'read', status: 'completed', preview: 'b' },
            { tool: 'write', status: 'completed', preview: 'c' },
            { tool: 'bash', status: 'error', preview: 'd', isError: true },
          ],
        }}
        status="completed"
      />,
    );

    expect(screen.getByText('读 2')).toBeTruthy();
    expect(screen.getByText('写 1')).toBeTruthy();
    expect(screen.getByText('命令 1')).toBeTruthy();
    expect(screen.getByText('失败 1')).toBeTruthy();
  });

  it('只有一种工具时不画分布条（单一色块没有信息量）', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{
          ok: true,
          result: 'done',
          calls: [
            { tool: 'glob', status: 'completed', preview: 'a' },
            { tool: 'glob', status: 'completed', preview: 'b' },
          ],
        }}
        status="completed"
      />,
    );

    expect(container.querySelector('.tool-call-run-code-distribution')).toBeNull();
  });

  it('多种工具时画分布条，段数等于工具数', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{
          ok: true,
          result: 'done',
          calls: [
            { tool: 'glob', status: 'completed', preview: 'a' },
            { tool: 'write', status: 'completed', preview: 'b' },
          ],
        }}
        status="completed"
      />,
    );

    const segments = container.querySelectorAll('.tool-call-run-code-distribution-segment');
    expect(segments).toHaveLength(2);
  });
});

describe('子调用筛选', () => {
  const calls = [
    { tool: 'glob', status: 'completed', preview: 'glob-hit' },
    { tool: 'read', status: 'completed', preview: 'read-hit' },
    { tool: 'glob', status: 'error', preview: 'glob-fail', isError: true },
  ];

  it('点工具 chip 只保留该工具的行，再点一次回到全部', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{ ok: true, result: 'done', calls }}
        status="completed"
      />,
    );
    openDetails();

    expect(screen.getByText('glob-hit')).toBeTruthy();
    expect(screen.getByText('read-hit')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'glob ×2 · 1 失败' }));
    expect(screen.getByText('glob-hit')).toBeTruthy();
    expect(screen.queryByText('read-hit')).toBeNull();

    // 再点一次取消筛选：不能出现「点了没反应」。
    fireEvent.click(screen.getByRole('button', { name: 'glob ×2 · 1 失败' }));
    expect(screen.getByText('read-hit')).toBeTruthy();
  });

  it('「只看失败」把成功行藏起来，并能在筛选后给出空态', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{ ok: true, result: 'done', calls }}
        status="completed"
      />,
    );
    openDetails();

    fireEvent.click(screen.getByRole('button', { name: '只看失败 1' }));
    expect(screen.getByText('glob-fail')).toBeTruthy();
    expect(screen.queryByText('glob-hit')).toBeNull();

    // 叠加工具筛选后没有任何命中：必须显式说「没有符合条件的」，而不是留一片空白。
    fireEvent.click(screen.getByRole('button', { name: 'read ×1' }));
    expect(screen.getByText('没有符合当前筛选条件的子调用。')).toBeTruthy();
  });

  it('行首序号用原始下标，过滤后不重新编号', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{ ok: true, result: 'done', calls }}
        status="completed"
      />,
    );
    openDetails();

    // 第三条（read 被过滤后只剩 glob）的序号应仍是 3。
    fireEvent.click(screen.getByRole('button', { name: '只看失败 1' }));
    const row = screen.getByText('glob-fail').closest('.tool-call-run-code-call');
    expect(row?.textContent).toContain('3');
  });
});

describe('长列表分页', () => {
  it('超过 40 条时只渲染前 40 条，并给出「显示全部」', () => {
    const many = Array.from({ length: 60 }, (_, index) => ({
      tool: 'glob',
      status: 'completed',
      preview: `hit-${index}`,
    }));

    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{ ok: true, result: 'done', calls: many, totalCalls: 60 }}
        status="completed"
      />,
    );
    openDetails();

    expect(screen.getByText('hit-39')).toBeTruthy();
    expect(screen.queryByText('hit-40')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /显示全部 60 条/ }));
    expect(screen.getByText('hit-59')).toBeTruthy();
  });
});

describe('原始输出兜底', () => {
  it('解析失败时铺原始输出，并说明原因', () => {
    render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={'{not-json'} status="completed" />,
    );

    expect(screen.getByText('原始输出')).toBeTruthy();
    expect(screen.getByText('{not-json')).toBeTruthy();
    // 关键：不能同时报「没有 return 结论」——那是另一种情况，会误导排查方向。
    expect(screen.queryByText(/但没有 return 任何结论/)).toBeNull();
  });

  it('跑完没 return 时说的是「没有结论」，不是原始输出', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'const x = 1;' }}
        output={{ ok: true, result: undefined, logs: ['ran'] }}
        status="completed"
      />,
    );

    expect(screen.getByText(/但没有 return 任何结论/)).toBeTruthy();
    expect(screen.queryByText('原始输出')).toBeNull();
  });
});
