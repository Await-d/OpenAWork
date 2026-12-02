// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDisplayPreferencesStore } from '../../../../../stores/settings/display-preferences.js';
import { useAuthStore } from '../../../../../stores/auth/auth.js';
import { RunCodeToolCallCard } from '../run-code-tool-call-card.js';

vi.mock('@openAwork/shared-ui', () => ({
  resolveToolVisualStatus: ({ isError, status }: { isError?: boolean; status?: string }) =>
    isError ? 'failed' : status === 'completed' ? 'completed' : 'running',
  //  反向依赖 ，而 App 会经 UnlockOverlay 加载
  // （模块求值时就调 ）。凡是渲染
  //  的测试都得补这一项，否则整份 mock 会缺导出。
  getProviderUiList: () => [],
}));

vi.mock('../../display/tool-icon.js', () => ({
  ToolIcon: () => <span data-testid="tool-icon" />,
}));

vi.mock('../../shared/tool-approval-actions.js', () => ({
  ToolApprovalActions: () => null,
}));

const { readMock } = vi.hoisted(() => ({ readMock: vi.fn() }));

vi.mock('@openAwork/web-client', () => ({
  createSubCallOutputClient: () => ({ read: readMock }),
}));

/**
 * 卡片「看得懂 / 看得出效果」的一组行为。
 *
 * 与 `run-code-tool-call-card.test.tsx` 的分工：那个文件守的是既有契约（结论常驻、
 * 截断提示、全文取回）；这里守的是本次新增的四件事——折叠态摘要、执行中形态
 * （代码 + 进度）、耗时条、以及结论形态分流（markdown / 空结论）。
 */
beforeEach(() => {
  useDisplayPreferencesStore.setState({ toolCallsExpandedByDefault: false });
  useAuthStore.setState({ accessToken: 'test-token', gatewayUrl: 'http://gateway' });
});

afterEach(() => {
  cleanup();
  useDisplayPreferencesStore.setState({ toolCallsExpandedByDefault: false });
  readMock.mockReset();
});

const completed = {
  ok: true,
  result: { scanned: 12, files: ['a.ts', 'b.ts'] },
  logs: ['[log] done'],
  calls: [
    { tool: 'glob', status: 'completed', preview: 'a.ts', durationMs: 60 },
    { tool: 'read', status: 'completed', preview: 'b.ts', durationMs: 20 },
  ],
  totalCalls: 2,
  degradedCalls: 0,
};

describe('RunCodeToolCallCard 折叠态摘要', () => {
  it('收起后只留标题行，并带上结论摘要（扫列表就能看出跑成了什么）', () => {
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    // 展开态没有摘要（结论本身就在下面）。
    expect(container.querySelector('.tool-call-run-code-headline')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /PTC 模式/ }));

    const headline = container.querySelector('.tool-call-run-code-headline');
    expect(headline).not.toBeNull();
    expect(headline?.textContent).toContain('scanned: 12');
    // 结论块已收起：不重复渲染同一份内容。
    expect(container.querySelector('.tool-call-run-code-result')).toBeNull();
  });

  it('收起态再次点击可展开（折叠不是单向的）', () => {
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    const header = screen.getByRole('button', { name: /PTC 模式/ });
    fireEvent.click(header);
    fireEvent.click(header);

    expect(container.querySelector('.tool-call-run-code-result')).not.toBeNull();
    expect(container.querySelector('.tool-call-run-code-headline')).toBeNull();
  });
});

describe('RunCodeToolCallCard 执行中形态', () => {
  it('执行中显示模型正在跑的代码（否则只能盯着「执行中…」）', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'const r = await tools.glob({ pattern: "*" });\nreturn r;' }}
        status="running"
      />,
    );

    expect(screen.getByText(/tools\.glob/)).toBeTruthy();
    // 代码块的行号与行数提示都在。
    expect(
      document.querySelectorAll('.tool-call-run-code-code-line-number').length,
    ).toBeGreaterThan(0);
  });

  it('执行中给出完成进度（进度条 + 头部文案）', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{
          code: 'await tools.read({ path: "a" });',
          _batchProgress: {
            completedCount: 1,
            totalCount: 4,
            subTools: [{ tool: 'read', status: 'running' }],
          },
        }}
        status="running"
      />,
    );

    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('1');
    expect(bar.getAttribute('aria-valuemax')).toBe('4');
    // 「子调用 1/4」而不是「已完成 1/4」：限定语必须在数字**前面**。写成「已完成」
    // 读起来像「整个任务已完成」，而同一屏的代码块正标着「执行中」——两个标签并排
    // 就是自相矛盾（都已完成了怎么还在执行）。
    expect(screen.getByText('子调用 1/4')).toBeTruthy();
    expect(screen.queryByText(/已完成 \d/)).toBeNull();
    expect(container.querySelector('.tool-call-run-code-progress-fill')).not.toBeNull();
  });

  it('执行中不报「没有返回结论」（那是结算时才成立的事实）', () => {
    render(
      <RunCodeToolCallCard input={{ code: 'await tools.read({ path: "a" });' }} status="running" />,
    );

    expect(screen.queryByText(/没有 return 任何结论/)).toBeNull();
  });
});

describe('RunCodeToolCallCard 结论形态', () => {
  it('markdown 结论按 markdown 渲染（不是一坨带井号的文本）', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return report;' }}
        output={{
          ok: true,
          result: '## 扫描结果\n\n- 12 个文件\n- 2 处命中',
          calls: [],
          totalCalls: 0,
          degradedCalls: 0,
        }}
        status="completed"
      />,
    );

    const markdown = container.querySelector('.tool-call-run-code-markdown');
    expect(markdown).not.toBeNull();
    expect(markdown?.querySelector('h2')?.textContent).toBe('扫描结果');
    expect(markdown?.querySelectorAll('li')).toHaveLength(2);
  });

  it('纯文本结论保留换行（不被 markdown 吞掉）', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return t;' }}
        output={{ ok: true, result: 'line1\nline2', calls: [], totalCalls: 0, degradedCalls: 0 }}
        status="completed"
      />,
    );

    const pre = container.querySelector('.tool-call-run-code-pre');
    expect(pre?.textContent).toBe('line1\nline2');
  });

  it('跑完却没有结论时明确说出来（空白会被读成「还没跑完」）', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'await tools.read({ path: "a" });' }}
        output={{ ok: true, result: null, calls: [], totalCalls: 0, degradedCalls: 0 }}
        status="completed"
      />,
    );

    expect(screen.getByText(/没有 return 任何结论/)).toBeTruthy();
  });

  it('结论区提供复制入口', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return t;' }}
        output={{ ok: true, result: 'line1\nline2', calls: [], totalCalls: 0, degradedCalls: 0 }}
        status="completed"
      />,
    );

    expect(screen.getByTitle('复制结论')).toBeTruthy();
  });
});

describe('RunCodeToolCallCard 详情区过程信息', () => {
  it('展开详情后给出耗时条，并指出最慢的一步', () => {
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));

    expect(container.querySelectorAll('.tool-call-run-code-timeline-segment')).toHaveLength(2);
    expect(screen.getByText(/最慢 glob/)).toBeTruthy();
  });

  it('只有一次调用时不画耗时条（100% 的色块没有信息量）', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{
          ok: true,
          result: 1,
          calls: [{ tool: 'glob', status: 'completed', durationMs: 10 }],
          totalCalls: 1,
          degradedCalls: 0,
        }}
        status="completed"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));

    expect(container.querySelector('.tool-call-run-code-timeline')).toBeNull();
  });

  it('长代码默认折叠到固定行数，可展开全部', () => {
    const code = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const { container } = render(
      <RunCodeToolCallCard input={{ code }} output={completed} status="completed" />,
    );

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));

    const visibleBefore = container.querySelectorAll('.tool-call-run-code-code-line-number').length;
    expect(visibleBefore).toBeLessThan(40);
    expect(screen.getByText(/还有 \d+ 行未显示/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /展开全部 40 行/ }));

    const visibleAfter = container.querySelectorAll('.tool-call-run-code-code-line-number').length;
    expect(visibleAfter).toBeGreaterThan(visibleBefore);
    expect(screen.queryByText(/还有 \d+ 行未显示/)).toBeNull();
  });

  it('撞审批时呈现「等待批准」，不再报「没有 return 任何结论」', () => {
    // 网关 `handlers/code.ts` 撞审批的真实形状：`ok: false` + `calls[]` 里 pending。
    const pendingOutput = {
      ok: false,
      result: { error: 'bash 需要用户批准，run_code 已暂停。' },
      logs: [],
      calls: [
        { tool: 'glob', status: 'completed', preview: 'a.ts' },
        { tool: 'bash', status: 'pending', isError: true, preview: '等待用户批准。' },
      ],
      totalCalls: 2,
      failure: { kind: 'pending-approval', message: 'bash 需要用户批准，run_code 已暂停。' },
    };

    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'await tools.bash({ command: "ls" });' }}
        output={pendingOutput}
        isError
        status="failed"
      />,
    );

    // 常驻「等待批准」，点名在等哪个子工具。
    expect(screen.getByText(/等待批准：bash/)).toBeTruthy();
    // 头部计数是「待审批」而不是「失败」。
    expect(screen.getByText(/1 待审批/)).toBeTruthy();
    expect(screen.queryByText(/1 失败/)).toBeNull();
    // 结论区不能报「跑完了却没 return」——那时脚本根本没跑完。
    expect(screen.queryByText(/没有 return 任何结论/)).toBeNull();

    // 子调用行在「详情」折叠区：展开后待审批那一行是暂停图标 + 「待审批」。
    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));
    const statuses = [...container.querySelectorAll('.tool-call-run-code-call-status')].map(
      (node) => node.textContent,
    );
    expect(statuses).toEqual(['完成', '待审批']);
    const icons = [...container.querySelectorAll('.tool-call-run-code-call-icon')].map(
      (node) => node.textContent,
    );
    expect(icons).toEqual(['✓', '⏸']);
  });
});
