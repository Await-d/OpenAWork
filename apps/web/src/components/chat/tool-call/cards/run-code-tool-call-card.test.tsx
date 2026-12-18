// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDisplayPreferencesStore } from '../../../../stores/settings/display-preferences.js';
import { RunCodeToolCallCard } from './run-code-tool-call-card.js';
import { useAuthStore } from '../../../../stores/auth/auth.js';

vi.mock('@openAwork/shared-ui', () => ({
  resolveToolVisualStatus: ({ isError, status }: { isError?: boolean; status?: string }) =>
    isError ? 'failed' : status === 'completed' ? 'completed' : 'running',
  //  反向依赖 ，而 App 会经 UnlockOverlay 加载
  // （模块求值时就调 ）。凡是渲染
  //  的测试都得补这一项，否则整份 mock 会缺导出。
  getProviderUiList: () => [],
}));

vi.mock('../display/tool-icon.js', () => ({
  ToolIcon: () => <span data-testid="tool-icon" />,
}));

vi.mock('../shared/tool-approval-actions.js', () => ({
  ToolApprovalActions: () => null,
}));

const { readMock, readManyMock, readResultMock } = vi.hoisted(() => ({
  readMock: vi.fn(),
  readManyMock: vi.fn(),
  readResultMock: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  createSubCallOutputClient: () => ({
    read: readMock,
    readMany: readManyMock,
    readResult: readResultMock,
  }),
}));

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

describe('RunCodeToolCallCard', () => {
  // 这些用例断言的是「卡片内容（结论区 / 详情）怎么渲染」，需要整卡默认展开。
  // PTC 卡的整卡折叠现在受 `toolCallsExpandedByDefault` 控制（此前是硬编码展开，
  // 导致设置失效）——默认折叠的回归在「整卡折叠跟设置走」用例里守。
  // 注意：`run_code` 归 `other` 类别，`useToolExpandDefault` 的 `overrides[category] ?? false`
  // 会在 overrides.other=false 时忽略全局开关，所以这里必须连类别偏好一起设成 true。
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
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={completedOutput}
        status="completed"
      />,
    );

    // 结论区默认就在 DOM 里 —— 这是这张卡存在的理由。
    expect(screen.getByText('结论')).toBeTruthy();
    // 对象结论走结构化键值视图（而不是一坨 JSON 文本）：键与值分开渲染，
    // 读者能扫出结构。
    expect(screen.getByText('count')).toBeTruthy();
    expect(container.querySelectorAll('.tool-call-run-code-field-value').length).toBeGreaterThan(0);
    expect(screen.getByText('sample')).toBeTruthy();
    // 代码与子调用默认折叠：显式收起详情后，详情体不在 DOM 里。「这次执行」的
    // 概览说明常驻（`glob a.ts` 摘要与子调用行是两个对象，后者才算"过程展开"）。
    ensureDetailsCollapsed();
    expect(screen.queryByText('return 1;')).toBeNull();
    expect(container.querySelector('.tool-call-run-code-calls')).toBeNull();
  });

  it('工具 return 的对象结论按字段一行一个渲染，内容字段折叠', () => {
    // 现场形状：模型把 `await tools.edit(...)` 的返回原样 return 回来。
    // 此前落进 JSON 兜底，用户看到的是 `{ before: "…" }` 这样的结构语法 +
    // 一整份文件内容刷屏。
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return await tools.edit({...});' }}
        output={{
          ok: true,
          result: {
            before: '/**\n * FusionSidebar\n */\nimport { useState } from "react";',
            after: '/**\n * FusionSidebar\n */\nexport const A = 1;',
            path: 'apps/web/src/components/layout/fusion/FusionSidebar.tsx',
            applied: true,
          },
          calls: [],
          totalCalls: 0,
        }}
        status="completed"
      />,
    );

    // 字段列表而不是 JSON 树：每行一个「键 → 值」。
    expect(container.querySelector('.tool-call-run-code-fields')).not.toBeNull();
    expect(container.querySelector('.tool-call-run-code-json-body')).toBeNull();
    // 路径与布尔值直接可读。
    expect(
      screen.getByText('apps/web/src/components/layout/fusion/FusionSidebar.tsx'),
    ).toBeTruthy();
    expect(screen.getByText('是')).toBeTruthy();
    // 内容字段折叠：给体量 + 首行，不铺全文。before 与 after 各一个，所以这里
    // 断言的是「恰好两处」——数量本身也是契约，少一个说明有字段没被折叠。
    expect(screen.getAllByText(/行 · \d+ 字符/)).toHaveLength(2);
    expect(container.textContent).not.toContain('import { useState }');
  });

  it('展开内容字段后才铺全文', () => {
    const full = '/**\n * header\n */\nconst a = 1;';
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return r;' }}
        output={{ ok: true, result: { before: full, path: 'a.tsx' }, calls: [], totalCalls: 0 }}
        status="completed"
      />,
    );

    expect(container.querySelector('.tool-call-run-code-field-full')).toBeNull();
    fireEvent.click(screen.getByTitle('展开这段内容'));
    expect(container.querySelector('.tool-call-run-code-field-full')?.textContent).toBe(full);
  });

  it('结论上方给出「这次执行」说明，让值有主语', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={completedOutput}
        status="completed"
      />,
    );

    // 没有这行时，`count: 2` 的「2」是什么的单位无从得知——这正是「只有结果，
    // 不知道问题是什么」的成因。说明只陈述事实：跑了哪个工具、带什么参数、
    // 结论有哪些字段，不编造「统计 / 汇总」这类它证明不了的动词。
    expect(screen.getByText(/glob a\.ts/)).toBeTruthy();
    expect(screen.getByText(/结论字段 count \/ sample/)).toBeTruthy();
    // 次数只在头部出现一次（headerMeta 的「2 个子调用」），这里不再重复。
    expect(screen.queryByText(/次子调用/)).toBeNull();
  });

  it('失败时不列结论字段：那份结论已被失败说明替换', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{
          ok: false,
          // 多键对象不会命中 `{ error }` 信封，所以它仍然走 JSON 结论分支 ——
          // 这样才能验到「失败时要不要列字段」这条判据本身。
          result: { count: 1, message: 'boom' },
          logs: [],
          calls: [{ tool: 'read', status: 'error', isError: true, preview: 'x', durationMs: 3 }],
          totalCalls: 1,
          degradedCalls: 0,
        }}
        status="completed"
      />,
    );

    // 目标保留（确实跑了 read），但不列字段：失败时正文是失败说明，列「count / message」
    // 只会让人去找一份已经不存在的结构化结论。
    expect(screen.getByText(/read x/)).toBeTruthy();
    expect(screen.queryByText(/结论字段/)).toBeNull();
  });

  it('纯计算脚本不渲染「这次执行」说明', () => {
    const pureOutput = { ok: true, result: { count: 2 }, calls: [], totalCalls: 0 };
    render(
      <RunCodeToolCallCard
        input={{ code: 'return { count: 2 };' }}
        output={pureOutput}
        status="completed"
      />,
    );

    // 反向守卫：没有子调用就没有「执行了什么」可说，写「执行了 0 次子调用」
    // 是把「没有」说成「有」。
    expect(screen.queryByText(/次子调用/)).toBeNull();
  });

  it('已有 output 时不再转圈：status 停在 running 也按完成态渲染', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={completedOutput}
        status="running"
      />,
    );

    // `tool_result` 可能因为提交边界 / 断线重连 / 事件乱序而没有写回这一份 part，
    // status 于是停在 running，而 output 已经落库。卡片必须自己收口，否则用户只能
    // 整页刷新才能看到结论（刷新走服务端快照，那里的 status 是 completed）。
    const root = container.querySelector('.tool-call-run-code');
    expect(root?.getAttribute('data-tool-status')).toBe('completed');
    expect(container.querySelector('.tool-call-run-code-spinner')).toBeNull();
    expect(screen.getByText('结论')).toBeTruthy();
  });

  it('没有 output 时仍保持执行中', () => {
    const { container } = render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} status="running" />,
    );

    // 反向守卫：兜底只认「output 已到」，不能把真正在跑的卡片提前判成完成。
    const root = container.querySelector('.tool-call-run-code');
    expect(root?.getAttribute('data-tool-status')).toBe('running');
    expect(container.querySelector('.tool-call-run-code-spinner')).not.toBeNull();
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

    expect(screen.getByText('2 个子调用 · 1 失败')).toBeTruthy();
  });

  it('耗时与结论体量各只出现一次（标题行 / 结论区标题已各自负责）', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={completedOutput}
        status="completed"
      />,
    );

    // 耗时只在标题行出现：概览行再放一枚「耗时」chip，同一屏就有两个相同数字，
    // 读者得反复确认是不是同一件事。
    expect(container.querySelectorAll('.tool-call-run-code-elapsed')).toHaveLength(1);
    // 结论体量只在结论区标题出现一次。
    expect(container.querySelectorAll('.tool-call-run-code-result-size')).toHaveLength(1);

    const chips = Array.from(container.querySelectorAll('.tool-call-run-code-chip')).map(
      (node) => node.textContent ?? '',
    );
    expect(chips.length).toBeGreaterThan(0);
    expect(chips.some((text) => text.startsWith('耗时'))).toBe(false);
    expect(chips.some((text) => text.startsWith('结论'))).toBe(false);
  });

  it('展开详情后能看到代码、日志与子调用', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'const x = await tools.glob({ pattern: "*" });' }}
        output={completedOutput}
        status="completed"
      />,
    );

    ensureDetailsOpen();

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
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'throw new Error("x")' }}
        output={{ ok: false, result: { error: 'boom' }, logs: [], calls: [], degradedCalls: 0 }}
        status="completed"
      />,
    );

    expect(screen.getByText('结论（执行失败）')).toBeTruthy();
    // `{ error }` 信封降级成纯文本：失败时用户唯一想看的就是原因本身，
    // 而不是 `error:` 键名后面跟着的那句话。
    expect(screen.getByText('boom')).toBeTruthy();
    expect(container.textContent).not.toContain('"error"');
  });

  it('工作区越界的失败结论渲染结构化失败卡，而不是一坨 JSON', () => {
    const escape =
      '工具 write 返回错误：目标路径超出当前工作区范围：/tmp/analyze-recovery.mjs' +
      '（当前工作区：/home/await/project/OpenAWork）\n可写入的位置：\n' +
      '  · 会话工作区内（推荐）\n  · 系统临时目录：/tmp';
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{
          ok: false,
          result: { error: escape },
          failure: { kind: 'exception', message: escape },
          logs: [],
          calls: [],
          degradedCalls: 0,
        }}
        status="completed"
      />,
    );

    // 走的是结构化失败卡（与直接调 write 时同一套渲染）
    expect(container.querySelector('.tool-failure-card')).not.toBeNull();
    expect(screen.getByText('超出工作区范围')).toBeTruthy();
    expect(screen.getByText('目标路径超出工作区范围')).toBeTruthy();
    // 结论区不再出现被转义的 JSON 外壳
    expect(container.textContent).not.toContain('"error":');
    // 同一段话只出现一次：失败说明行不再重复（它和 result.error 同源）
    expect(container.querySelectorAll('.tool-call-run-code-failure').length).toBe(0);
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
    expect(screen.getByText('2 个子调用')).toBeTruthy();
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

describe('RunCodeToolCallCard 日志截断', () => {
  // 本组与上面的 describe 是**同级**，它的 afterEach(cleanup) 不覆盖这里。
  // 漏掉这行，第二个用例会看到第一个用例残留的 DOM（报「应不存在却存在」）。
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

  /** 只保留本组用例关心的字段，避免被其它 fixture 变化牵连。 */
  const withTruncated = (logsTruncated: number) => ({
    ok: true,
    result: { count: 1 },
    logs: ['[log] 前 200 条里的最后一条'],
    logsTruncated,
    calls: [{ tool: 'read', status: 'completed', isError: false, preview: 'x', durationMs: 3 }],
    totalCalls: 1,
    degradedCalls: 0,
  });

  it('超限时在「日志」标签旁显示省略条数', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={withTruncated(5)}
        status="completed"
      />,
    );

    ensureDetailsOpen();

    expect(screen.getByText(/已省略 5 条/)).toBeTruthy();
  });

  it('未超限时不出现省略提示（避免伪造「有内容被丢」的错觉）', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={withTruncated(0)}
        status="completed"
      />,
    );

    ensureDetailsOpen();

    expect(screen.queryByText(/已省略/)).toBeNull();
  });
});

describe('RunCodeToolCallCard 明细截断', () => {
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

  const truncated = {
    ok: true,
    result: 1,
    logs: [],
    calls: [{ tool: 'read', status: 'completed', isError: false, preview: 'x', durationMs: 3 }],
    totalCalls: 210,
    callsTruncated: 209,
    degradedCalls: 0,
  };

  it('头部显示真实总数，而不是明细条数', () => {
    render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={truncated} status="completed" />,
    );

    expect(screen.getByText('210 个子调用')).toBeTruthy();
  });

  it('展开详情后提示明细已省略（否则用户以为是渲染 bug）', () => {
    render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={truncated} status="completed" />,
    );

    ensureDetailsOpen();

    expect(screen.getByText(/另有 209 条明细已省略/)).toBeTruthy();
  });
});

describe('RunCodeToolCallCard 失败归属', () => {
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

  const failedOutput = (kind: string) => ({
    ok: false,
    result: { error: 'boom' },
    logs: [],
    calls: [],
    totalCalls: 0,
    degradedCalls: 0,
    failure: { kind, message: 'boom' },
  });

  it('已知 kind 显示中文标签（用户能判断该重试还是改代码）', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={failedOutput('timeout')}
        status="completed"
      />,
    );

    expect(screen.getByText('结论（执行失败 · 超时）')).toBeTruthy();
  });

  it('未知 kind 原样展示，不吞掉线索', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={failedOutput('future-kind')}
        status="completed"
      />,
    );

    expect(screen.getByText(/future-kind/)).toBeTruthy();
  });

  it('没有 failure 字段时退回通用文案', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{ ok: false, result: { error: 'boom' }, logs: [], calls: [], degradedCalls: 0 }}
        status="completed"
      />,
    );

    expect(screen.getByText('结论（执行失败）')).toBeTruthy();
  });
});

/**
 * 子调用全文入口。
 *
 * 全文**不随 tool_result 下发**（那是模型上下文），所以这里锁的是三件事：
 * 未点击前只有一个按钮、点击后按需拉取并展示、以及「没有全文」与「拉取失败」
 * 必须渲染成不同的东西 —— 前者静默提示已过保留期，后者给重试。
 */
describe('RunCodeToolCallCard 子调用全文', () => {
  beforeEach(() => {
    useAuthStore.setState({ accessToken: 'test-token', gatewayUrl: 'http://gateway' });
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
  });

  afterEach(() => {
    cleanup();
    readMock.mockReset();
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

  const output = {
    ok: true,
    result: { count: 1 },
    logs: [],
    calls: [{ tool: 'read', status: 'completed', isError: false, preview: 'head…', durationMs: 3 }],
    totalCalls: 1,
    degradedCalls: 0,
  };

  const renderCard = () =>
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={output}
        status="completed"
        sessionId="session-1"
        toolCallId="call-1"
      />,
    );

  it('点击后按需拉取并展示全文', async () => {
    readMock.mockResolvedValue({ kind: 'json', text: '{"content":"完整正文"}' });
    renderCard();

    ensureDetailsOpen();
    fireEvent.click(screen.getByRole('button', { name: '完整输出' }));

    expect(await screen.findByText(/完整正文/)).toBeTruthy();
    // 请求参数必须带会话与父调用 id：落盘键以它们为准，传错就拉到别人的文件。
    expect(readMock).toHaveBeenCalledTimes(1);
    expect(readMock.mock.calls[0]?.[1]).toMatchObject({
      sessionId: 'session-1',
      toolCallId: 'call-1',
      index: 0,
    });
  });

  it('没有全文时提示已过保留期，而不是报错', async () => {
    readMock.mockResolvedValue(null);
    renderCard();

    ensureDetailsOpen();
    fireEvent.click(screen.getByRole('button', { name: '完整输出' }));

    expect(await screen.findByText(/已过保留期/)).toBeTruthy();
    // 「没有全文」不该出现重试入口——那会让用户对不存在的东西反复重试。
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('拉取失败时给重试入口', async () => {
    readMock.mockRejectedValue(new Error('boom'));
    renderCard();

    ensureDetailsOpen();
    fireEvent.click(screen.getByRole('button', { name: '完整输出' }));

    expect(await screen.findByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('缺少 sessionId 时不发请求（不显示按钮也无法触发）', async () => {
    readMock.mockResolvedValue({ kind: 'string', text: 'x' });
    render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={output} status="completed" />,
    );

    ensureDetailsOpen();
    fireEvent.click(screen.getByRole('button', { name: '完整输出' }));

    expect(readMock).not.toHaveBeenCalled();
  });
});

describe('RunCodeToolCallCard 失败说明', () => {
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

  it('failure.message 必须常驻显示，而不是只显示一类标签', () => {
    render(
      <RunCodeToolCallCard
        input={{ code: 'await tools.write({ path: "a" });' }}
        output={{
          ok: false,
          result: { error: '检测到重放不一致' },
          logs: [],
          calls: [],
          totalCalls: 0,
          degradedCalls: 0,
          failure: {
            kind: 'replay-divergence',
            message: '上次已完成的 1 个副作用子调用（write）在本次重放中没有被取回。',
          },
        }}
        status="completed"
        isError
      />,
    );

    // 说明正文可见（不折叠、不截断）。
    expect(screen.getByText(/在本次重放中没有被取回/)).toBeTruthy();
    // 标签也在，两者互补而不是二选一。
    expect(screen.getByText(/重放不一致，副作用可能重复/)).toBeTruthy();
  });

  it('没有 failure 时不渲染空说明块', () => {
    const { container } = render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={{ ok: true, result: 1, logs: [], calls: [], totalCalls: 0, degradedCalls: 0 }}
        status="completed"
      />,
    );
    expect(container.querySelector('.tool-call-run-code-failure')).toBeNull();
  });
});

/**
 * 完整结论入口。
 *
 * 结论超过 `CODE_RUN_RESULT_MAX_CHARS`（20 000 字符）时网关把它裁成「头部 + 提示」
 * 并把全文落盘。这里锁三件事：**只有裁过才给入口**（结论完整时按钮只会点了看到
 * 同一段文本）、点击后把落盘全文展示出来、没有全文时提示已过保留期而不是报错。
 */
describe('RunCodeToolCallCard 完整结论', () => {
  beforeEach(() => {
    useAuthStore.setState({ accessToken: 'test-token', gatewayUrl: 'http://gateway' });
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
  });

  afterEach(() => {
    cleanup();
    readResultMock.mockReset();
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

  const truncatedOutput = {
    ok: true,
    result: '{"rows":[1,2,3…（结论已截断，共 30000 字符）',
    // 关键信号：非 0 才说明网关裁过，且已把全文落盘。
    resultTruncated: 30_000,
    logs: [],
    calls: [],
    totalCalls: 0,
    degradedCalls: 0,
  };

  const renderCard = (output: Record<string, unknown> = truncatedOutput) =>
    render(
      <RunCodeToolCallCard
        input={{ code: 'return 1;' }}
        output={output}
        status="completed"
        sessionId="session-1"
        toolCallId="call-1"
      />,
    );

  it('结论被裁剪时给入口，点击后展示落盘全文', async () => {
    readResultMock.mockResolvedValue({ kind: 'json', text: '{"rows":[1,2,3]}' });
    renderCard();

    fireEvent.click(screen.getByRole('button', { name: '查看完整结论' }));

    expect(await screen.findByText(/完整结论（30000 字符）/)).toBeTruthy();
    expect(screen.getByText('{"rows":[1,2,3]}')).toBeTruthy();
    // 请求必须带会话与父调用 id：落盘键以它们为准，传错就拉到别人的文件。
    expect(readResultMock.mock.calls[0]?.[1]).toMatchObject({
      sessionId: 'session-1',
      toolCallId: 'call-1',
    });
  });

  it('结论完整时不给入口（点了只会看到同一段文本）', () => {
    renderCard({ ...truncatedOutput, resultTruncated: undefined, result: '{"rows":[1]}' });

    expect(screen.queryByRole('button', { name: '查看完整结论' })).toBeNull();
  });

  it('没有落盘时提示已过保留期，而不是报错', async () => {
    readResultMock.mockResolvedValue(null);
    renderCard();

    fireEvent.click(screen.getByRole('button', { name: '查看完整结论' }));

    expect(await screen.findByText(/已过保留期/)).toBeTruthy();
  });

  it('拉取失败时提示可重试，且按钮回到可点状态', async () => {
    readResultMock.mockRejectedValue(new Error('boom'));
    renderCard();

    fireEvent.click(screen.getByRole('button', { name: '查看完整结论' }));

    expect(await screen.findByText(/拉取失败/)).toBeTruthy();
    // 失败后必须还能再点 —— 否则用户唯一的出路是刷新页面。
    expect(screen.getByRole('button', { name: '查看完整结论' })).toBeTruthy();
  });
});
