// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDisplayPreferencesStore } from '../../../../stores/settings/display-preferences.js';
import { RunCodeToolCallCard } from './run-code-tool-call-card.js';
import { useAuthStore } from '../../../../stores/auth/auth.js';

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

const { readMock } = vi.hoisted(() => ({ readMock: vi.fn() }));

vi.mock('@openAwork/web-client', () => ({
  createSubCallOutputClient: () => ({ read: readMock }),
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
    // 认不出的错误形态仍按原文铺开（不硬凑字段）
    expect(screen.getByText(/"error": "boom"/)).toBeTruthy();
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

describe('RunCodeToolCallCard 日志截断', () => {
  // 本组与上面的 describe 是**同级**，它的 afterEach(cleanup) 不覆盖这里。
  // 漏掉这行，第二个用例会看到第一个用例残留的 DOM（报「应不存在却存在」）。
  afterEach(() => {
    cleanup();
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

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));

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

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));

    expect(screen.queryByText(/已省略/)).toBeNull();
  });
});

describe('RunCodeToolCallCard 明细截断', () => {
  afterEach(() => {
    cleanup();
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

    expect(screen.getByText('210 次调用')).toBeTruthy();
  });

  it('展开详情后提示明细已省略（否则用户以为是渲染 bug）', () => {
    render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={truncated} status="completed" />,
    );

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));

    expect(screen.getByText(/另有 209 条明细已省略/)).toBeTruthy();
  });
});

describe('RunCodeToolCallCard 失败归属', () => {
  afterEach(() => {
    cleanup();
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
  });

  afterEach(() => {
    cleanup();
    readMock.mockReset();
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

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));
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

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));
    fireEvent.click(screen.getByRole('button', { name: '完整输出' }));

    expect(await screen.findByText(/已过保留期/)).toBeTruthy();
    // 「没有全文」不该出现重试入口——那会让用户对不存在的东西反复重试。
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('拉取失败时给重试入口', async () => {
    readMock.mockRejectedValue(new Error('boom'));
    renderCard();

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));
    fireEvent.click(screen.getByRole('button', { name: '完整输出' }));

    expect(await screen.findByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('缺少 sessionId 时不发请求（不显示按钮也无法触发）', async () => {
    readMock.mockResolvedValue({ kind: 'string', text: 'x' });
    render(
      <RunCodeToolCallCard input={{ code: 'return 1;' }} output={output} status="completed" />,
    );

    fireEvent.click(screen.getByRole('button', { name: /展开详情/ }));
    fireEvent.click(screen.getByRole('button', { name: '完整输出' }));

    expect(readMock).not.toHaveBeenCalled();
  });
});

describe('RunCodeToolCallCard 失败说明', () => {
  afterEach(cleanup);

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
