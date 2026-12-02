// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RunCodeJsonView } from './json-view.js';
import { RunCodeResultSection } from './result-section.js';
import { buildRunCodeView } from './view-model.js';

vi.mock('@openAwork/shared-ui', () => ({
  resolveToolVisualStatus: () => 'completed',
  getProviderUiList: () => [],
  // diff 视图本身在 shared-ui 里有独立测试；这里只验证「结论区把 diff 交给了它」。
  UnifiedCodeDiff: ({ diffText }: { diffText: string }) => (
    <div data-testid="unified-diff">{diffText}</div>
  ),
}));

afterEach(cleanup);

function renderJson(value: unknown) {
  return render(<RunCodeJsonView value={value} text={JSON.stringify(value, null, 2)} />);
}

function buildView(result: unknown) {
  return buildRunCodeView({
    input: {},
    output: { ok: true, result, calls: [] },
    visualState: 'completed',
  });
}

/**
 * 结论的**形状分流**在渲染层的落点。
 *
 * 判据本身由 `result-shape.test.ts` 逐个钉死（含误判防护），这里只守一件事：
 * 识别出的形状**真的被画成了对应的视图**，且「原始 JSON」退路可用。
 *
 * 之所以要单独一层：形状函数返回 `{ kind: 'table' }` 而渲染层忘了接分支，是
 * 最容易发生的退化——类型检查发现不了（`RunCodeShapedResult` 里 `return null` 合法），
 * 只有 DOM 断言能挡住。
 */
describe('结论形状的渲染落点', () => {
  it('同构对象数组渲染成表格，而不是键值树', () => {
    const { container } = renderJson([
      { file: 'src/a.ts', status: 'ok' },
      { file: 'src/b.ts', status: 'ok' },
    ]);

    expect(container.querySelector('.result-table')).not.toBeNull();
    expect(container.querySelector('.tool-call-run-code-json-key')).toBeNull();
    expect(screen.getByText('src/a.ts')).toBeTruthy();
  });

  it('嵌套对象数组渲染成行卡（表格放不下容器值）', () => {
    const { container } = renderJson([
      { title: '第一项', meta: { owner: 'me' } },
      { title: '第二项', meta: { owner: 'you' } },
    ]);

    expect(container.querySelector('.result-row')).not.toBeNull();
    expect(container.querySelector('.result-table')).toBeNull();
  });

  it('路径数组渲染成路径清单（含公共前缀折叠）', () => {
    const { container } = renderJson(['src/components/a.ts', 'src/components/b.ts']);

    expect(container.querySelector('.path-list')).not.toBeNull();
    expect(container.querySelector('.tool-call-run-code-metric')).toBeNull();
  });

  it('标量对象渲染成指标条，零值计数不着色', () => {
    const { container } = renderJson({ total: 12, failed: 0, ok: true });
    const metrics = Array.from(container.querySelectorAll('.tool-call-run-code-metric'));

    expect(metrics).toHaveLength(3);
    const failed = metrics.find((metric) => metric.textContent?.includes('failed'));
    // 0 个失败不是「好消息」也不是「坏消息」，不该被涂成任何语义色。
    // 实现层把「没有语义色」写成 `data-tone="none"`（而不是省略属性）：
    // CSS 里没有 `none` 规则，效果等价于中性，但属性存在让 DOM 断言可以区分
    // 「显式中性」与「忘了设 tone」。
    expect(failed?.getAttribute('data-tone')).toBe('none');
    const ok = metrics.find((metric) => metric.textContent?.includes('ok'));
    expect(ok?.getAttribute('data-tone')).toBe('ok');
  });

  it('普通对象保持键值树，且不出现「原始 JSON」按钮', () => {
    const { container } = renderJson({ alpha: 1, nested: { beta: 2 } });

    expect(container.querySelector('.tool-call-run-code-json-key')).not.toBeNull();
    expect(screen.queryByText('原始 JSON')).toBeNull();
  });
});

/**
 * 「原始 JSON」退路。
 *
 * 形状识别是启发式的，可能把一份本来有别的含义的数据认成表格。没有回到无损视图的
 * 入口，「智能渲染」就变成了「静默丢结构」——这条退路是形状视图能上线的**前提**。
 */
describe('原始 JSON 退路', () => {
  it('识别出形状后可以切回无损键值树，再切回来', () => {
    // 两行起才是表格：单行数组当表格没有收益，判据会退回键值树。
    const { container } = renderJson([
      { file: 'src/a.ts', status: 'ok' },
      { file: 'src/b.ts', status: 'ok' },
    ]);
    expect(container.querySelector('.result-table')).not.toBeNull();

    fireEvent.click(screen.getByText('原始 JSON'));
    expect(container.querySelector('.result-table')).toBeNull();
    expect(container.querySelector('.tool-call-run-code-json-key')).not.toBeNull();

    fireEvent.click(screen.getByText('可视化视图'));
    expect(container.querySelector('.result-table')).not.toBeNull();
    expect(container.querySelector('.tool-call-run-code-json-key')).toBeNull();
  });
});

/**
 * diff 结论。
 *
 * 两条一起守：**diff 要走 diff 视图**，**markdown 不能被 diff 判据抢走**。
 * 后者是真实风险——diff 的 `- 已删除的一行` 恰好命中 markdown 的无序列表判据，
 * 两个判据的顺序一调换，markdown 报告就会被画成一份「列表」。
 */
describe('diff 结论的分流', () => {
  const DIFF_TEXT = [
    '--- a/src/x.ts',
    '+++ b/src/x.ts',
    '@@ -1,3 +1,3 @@',
    '- const a = 1;',
    '+ const a = 2;',
    '  const b = 3;',
  ].join('\n');

  it('unified diff 走 diff 视图而不是纯文本', () => {
    const view = buildView(DIFF_TEXT);
    expect(view.result.diff).toBe(true);
    expect(view.result.kind).toBe('text');

    render(
      <RunCodeResultSection view={view} failed={false} showFailureCard={false} running={false} />,
    );

    expect(screen.getByTestId('unified-diff')).toBeTruthy();
  });

  it('markdown 报告不会被 diff 判据抢走', () => {
    const view = buildView(['# 检查结果', '', '- 第一项通过', '- 第二项通过'].join('\n'));

    expect(view.result.diff).toBe(false);
    expect(view.result.kind).toBe('markdown');
  });
});
