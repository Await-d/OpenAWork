// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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
// 多数用例断言「卡片内容怎么渲染」，需要整卡默认展开（run_code 归 other 类别，
// 必须连 overrides.other 一起开，见 useToolExpandDefault 的 overrides[category] ?? false）。
// 整卡收起态（默认设置下的形态）由「整卡折叠跟设置走」用例守。
const EXPANDED_PREFS = {
  executionTraceMode: 'collapse-after-answer',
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
} as const;
const COLLAPSED_PREFS = {
  executionTraceMode: 'collapse-after-answer',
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
} as const;

beforeEach(() => {
  useDisplayPreferencesStore.setState({ ...EXPANDED_PREFS });
  useAuthStore.setState({ accessToken: 'test-token', gatewayUrl: 'http://gateway' });
});

afterEach(() => {
  cleanup();
  // 档位是全局状态：漏掉重置会让后面的用例继承「完全不折叠」，表现为一堆「按钮找不到」。
  useDisplayPreferencesStore.setState({ ...COLLAPSED_PREFS });
  readMock.mockReset();
});

/** 整卡收起态（默认设置）的展开路径：点标题行一次。 */
function ensureCardOpen() {
  const header = screen.getByRole('button', { name: /运行代码/ });
  if (header.getAttribute('aria-expanded') === 'false') fireEvent.click(header);
}

/** 详情体的到达路径与偏好无关：开着的直接用，收着的点一次。 */
/** 详情体的收起路径与偏好无关：开着的点一次「收起详情」，收着的直接用。 */
function ensureDetailsCollapsed() {
  const expanded = screen.queryByRole('button', { name: /收起详情/ });
  if (expanded) fireEvent.click(expanded);
}

function ensureDetailsOpen() {
  const collapsed = screen.queryByRole('button', { name: /展开详情/ });
  if (collapsed) fireEvent.click(collapsed);
}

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
  // 默认设置（other 类别不展开）下整卡就是收起态：标题行 + 结论摘要。
  it('默认设置下整卡收起，只留标题行并带上结论摘要（扫列表就能看出跑成了什么）', () => {
    useDisplayPreferencesStore.setState({ ...COLLAPSED_PREFS });
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    // 收起态没有结论块（结论让位给首行摘要）。
    expect(container.querySelector('.tool-call-run-code-result')).toBeNull();
    const headline = container.querySelector('.tool-call-run-code-headline');
    expect(headline).not.toBeNull();
    expect(headline?.textContent).toContain('scanned: 12');
  });

  it('收起态点标题行可展开（折叠不是单向的）', () => {
    useDisplayPreferencesStore.setState({ ...COLLAPSED_PREFS });
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    expect(container.querySelector('.tool-call-run-code-headline')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /运行代码/ }));

    expect(container.querySelector('.tool-call-run-code-result')).not.toBeNull();
    expect(container.querySelector('.tool-call-run-code-headline')).toBeNull();
  });

  it('整卡折叠跟设置走：打开「工具调用默认展开」后新渲染的卡片直接展开', () => {
    useDisplayPreferencesStore.setState({ ...EXPANDED_PREFS });
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    // 偏好开 → 整卡展开，结论区就位，摘要让位。
    expect(container.querySelector('.tool-call-run-code-result')).not.toBeNull();
    expect(container.querySelector('.tool-call-run-code-headline')).toBeNull();
  });

  it('偏好变化即时生效：挂载后切换设置，整卡立即跟随（不必重新挂载）', () => {
    useDisplayPreferencesStore.setState({ ...COLLAPSED_PREFS });
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );
    expect(container.querySelector('.tool-call-run-code-headline')).not.toBeNull();

    act(() => {
      useDisplayPreferencesStore.setState({ ...EXPANDED_PREFS });
    });
    expect(container.querySelector('.tool-call-run-code-result')).not.toBeNull();

    act(() => {
      useDisplayPreferencesStore.setState({ ...COLLAPSED_PREFS });
    });
    // 反向同样收回去，否则卡片会一直展开到组件重新挂载。
    expect(container.querySelector('.tool-call-run-code-result')).toBeNull();
    expect(container.querySelector('.tool-call-run-code-headline')).not.toBeNull();
  });

  it('执行中的卡片不因折叠偏好收起（进度与实时行必须可见）', () => {
    useDisplayPreferencesStore.setState({ ...COLLAPSED_PREFS });
    const { container } = render(
      <RunCodeToolCallCard
        input={{
          code: 'await tools.glob({ pattern: "*" });',
          _batchProgress: {
            completedCount: 1,
            totalCount: 2,
            subTools: [{ tool: 'glob', status: 'running' }],
          },
        }}
        status="running"
      />,
    );

    // running 是 shouldAutoExpand：偏好收起也不能把正在跑的卡收起来。
    expect(container.querySelector('.tool-call-run-code-progress-fill')).not.toBeNull();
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

    ensureCardOpen();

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

    ensureCardOpen();

    expect(screen.getByTitle('复制结论')).toBeTruthy();
  });
});

describe('RunCodeToolCallCard 详情区过程信息', () => {
  it('展开详情后给出耗时条，并指出最慢的一步', () => {
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    ensureDetailsOpen();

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

    ensureDetailsOpen();

    expect(container.querySelector('.tool-call-run-code-timeline')).toBeNull();
  });

  it('长代码默认折叠到固定行数，可展开全部', () => {
    const code = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const { container } = render(
      <RunCodeToolCallCard input={{ code }} output={completed} status="completed" />,
    );

    ensureDetailsOpen();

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
    ensureDetailsOpen();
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

/**
 * 折叠偏好必须**真的**作用到这张卡上。
 *
 * 此前的实现在详情区写死 `shouldExpandByDefault: false`，于是「完全不折叠」档只让过程段
 * 平铺，PTC 卡自身的代码 / 日志 / 子调用仍要逐张点一次——档位名与观感对不上，而其余
 * 所有工具卡（batch / block / inline / computer_use / web_search）都已接同一条口径。
 */
describe('RunCodeToolCallCard 折叠偏好', () => {
  it('「完全不折叠」档下详情区直接展开（过程不必再点一次）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'never-collapse' });

    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    // 详情体就位：耗时条与子调用行都在，入口按钮已经是「收起详情」。
    expect(container.querySelector('.tool-call-run-code-details')).not.toBeNull();
    expect(container.querySelectorAll('.tool-call-run-code-timeline-segment')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /收起详情/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /展开详情/ })).toBeNull();
  });

  it('档位在卡片已挂载之后再切换，也会立即生效（不必等重新挂载）', () => {
    // 整卡与详情现在都跟 useToolExpandDefault 走；在「收起」基线上切换才能观察到
    // 「收 → 开 → 收」的完整往返（展开基线上初始就是展开态，看不出变化）。
    useDisplayPreferencesStore.setState({ ...COLLAPSED_PREFS });
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );
    ensureCardOpen();

    // 默认档（回答完成后折叠）下详情是收着的。
    expect(container.querySelector('.tool-call-run-code-details')).toBeNull();

    act(() => {
      useDisplayPreferencesStore.setState({ executionTraceMode: 'never-collapse' });
    });

    // 偏好变化即重设：用户在设置里切档后回头看历史消息，卡片必须当场展开。
    expect(container.querySelector('.tool-call-run-code-details')).not.toBeNull();

    act(() => {
      useDisplayPreferencesStore.setState({ executionTraceMode: 'collapse-after-answer' });
    });

    // 反向同样要收回去，否则卡片会一直展开到组件重新挂载。
    expect(container.querySelector('.tool-call-run-code-details')).toBeNull();
  });

  it('只有详情跟偏好走：整卡收起仍是用户动作，结论常驻不因档位而变', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'never-collapse' });

    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={completed} status="completed" />,
    );

    // 结论区（这张卡的主体）与偏好无关，始终在。
    expect(container.querySelector('.tool-call-run-code-result')).not.toBeNull();

    // 整卡收起后结论让位给首行摘要——这是用户点标题行的效果，不是偏好驱动的结果。
    fireEvent.click(screen.getByRole('button', { name: /运行代码/ }));
    expect(container.querySelector('.tool-call-run-code-headline')).not.toBeNull();
  });
});

/**
 * 详情体包了 `ToolCardExpansionProvider`：用户点开「展开详情」就是「我要看过程」，
 * 里面的子调用预览不该再各自要求一次点击（40 行 = 41 次点击）。反向同样要守住：
 * 运行中直接摊开的实时行不在那张 provider 里，逐行展开仍然保留。
 */
describe('RunCodeToolCallCard 详情体内的嵌套预览', () => {
  // 网关给每条子调用只带 300 字符的 JSON preview，换行是**字面转义**；这里照抄那个形状，
  // 才能让 `summarizeCallPreview` 判成「展开后有更多信息」。
  const longPreview = JSON.stringify({
    path: 'a.ts',
    content: Array.from({ length: 12 }, (_, index) => `line ${index}`).join('\n'),
  });

  const manyLines = {
    ok: true,
    result: 1,
    calls: [{ tool: 'read', status: 'completed', preview: longPreview, durationMs: 5 }],
    totalCalls: 1,
    degradedCalls: 0,
  };

  it('展开详情后预览直接铺全量，不必再逐行点一次', () => {
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={manyLines} status="completed" />,
    );

    // 详情收着时列表根本不在 DOM 里（先显式收起，偏好可能默认展开）。
    ensureDetailsCollapsed();
    expect(container.querySelector('.tool-call-run-code-calls')).toBeNull();

    ensureDetailsOpen();

    // 全量预览就位，行内摘要让位；行按钮已禁用（没有第二件事可点）。
    expect(container.querySelector('.tool-call-run-code-call-preview-full')?.textContent).toContain(
      'line 11',
    );
    expect(container.querySelector('.tool-call-run-code-call-preview')).toBeNull();
    const row = container.querySelector<HTMLButtonElement>('.tool-call-run-code-call-main');
    expect(row?.disabled).toBe(true);
  });

  it('运行中直接摊开的实时行不在 provider 里，逐行展开仍然保留', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{
          code: 'await tools.read({ path: "a" });',
          _batchProgress: {
            completedCount: 0,
            totalCount: 1,
            subTools: [{ tool: 'read', status: 'running', partialOutput: longPreview }],
          },
        }}
        status="running"
      />,
    );

    // 实时行不需要点开详情就能看到（另一个契约），但它仍是可展开的。
    expect(container.querySelector('.tool-call-run-code-call-preview-full')).toBeNull();
    const row = container.querySelector<HTMLButtonElement>('.tool-call-run-code-call-main');
    expect(row?.disabled).toBe(false);

    fireEvent.click(row as HTMLButtonElement);

    expect(container.querySelector('.tool-call-run-code-call-preview-full')?.textContent).toContain(
      'line 11',
    );
  });
});
