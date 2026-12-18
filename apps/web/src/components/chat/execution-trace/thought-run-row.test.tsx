// @vitest-environment jsdom

/**
 * 「简洁」档展开体里的思考 run 行（`ThoughtRunRow`）。
 *
 * 这个组件是唯一一个「连续同类再聚」的交互入口：折叠态必须只有一行，展开后必须
 * **逐段**铺开（不是把所有思考拼成一段）——两处口径漂移的直接后果就是用户回到
 * 「多条思考被合并成一条」的老行为（本改造要解决的那个缺陷）。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ThoughtRunRow } from './thought-run-row.js';
import type { ExecutionProcessItem } from './group-execution-segments.js';

afterEach(() => {
  cleanup();
});

type ThoughtItem = Extract<ExecutionProcessItem, { type: 'reasoning' }>;

/** 造一个带起止时间的思考项（摘要里的秒数由这两个字段算出）。 */
function reasoning(id: string, text: string, durationMs?: number): ThoughtItem {
  return {
    type: 'reasoning',
    part: {
      id,
      type: 'reasoning',
      text,
      ...(durationMs === undefined ? {} : { startedAt: 0, endedAt: durationMs }),
    },
  };
}

function renderRun(items: ThoughtItem[], options: { streaming?: boolean } = {}) {
  return render(
    <ThoughtRunRow
      items={items}
      renderText={(part) => <span data-testid={`text-${part.id}`}>{part.text}</span>}
      streaming={options.streaming === true}
    />,
  );
}

describe('ThoughtRunRow', () => {
  it('折叠态只有一行「思考」，正文不渲染', () => {
    const { container } = renderRun([
      reasoning('r1', '第一段', 2100),
      reasoning('r2', '第二段', 1800),
    ]);

    const header = container.querySelector('.execution-thought-run-header');
    expect(header).not.toBeNull();
    expect(header?.textContent).toContain('思考');
    // 两段合计 3.90s —— 头部是 run 级汇总，不是单段时长
    expect(header?.textContent).toContain('3.90s');
    // 收起时正文一个都不在（否则「一行」的承诺失效）
    expect(screen.queryByTestId('text-r1')).toBeNull();
    expect(screen.queryByTestId('text-r2')).toBeNull();
  });

  it('展开后逐段铺开，多段带序号', () => {
    const { container } = renderRun([reasoning('r1', '第一段'), reasoning('r2', '第二段')]);

    fireEvent.click(container.querySelector('.execution-thought-run-header')!);

    // 逐段：两段各是独立节点，而不是拼接成一个
    expect(screen.getByTestId('text-r1').textContent).toBe('第一段');
    expect(screen.getByTestId('text-r2').textContent).toBe('第二段');
    // 段数 > 1 才标序号（单段标「思考 1」会让人以为后面还有一段）
    expect(container.querySelectorAll('.execution-thought-run-index')).toHaveLength(2);
  });

  it('单段思考不标序号', () => {
    const { container } = renderRun([reasoning('r1', '只有一段')]);

    fireEvent.click(container.querySelector('.execution-thought-run-header')!);

    expect(screen.getByTestId('text-r1')).not.toBeNull();
    expect(container.querySelectorAll('.execution-thought-run-index')).toHaveLength(0);
  });

  it('流式期间头部标「进行中」', () => {
    const { container } = renderRun([reasoning('r1', '正在想')], { streaming: true });

    expect(container.querySelector('.execution-trace-status')?.textContent).toBe('进行中');
  });

  it('空 run 不渲染（不留一个点不开的空行）', () => {
    const { container } = renderRun([]);

    expect(container.querySelector('.execution-thought-run')).toBeNull();
  });

  it('缺起止时间的思考只写「思考」、不报假秒数', () => {
    const { container } = renderRun([reasoning('r1', '没有计时')]);

    const header = container.querySelector('.execution-thought-run-header');
    expect(header?.textContent).toContain('思考');
    // 「思考」之后不得跟着任何秒数（宁可不写，也不能报一个偏小的假时长）
    expect(header?.textContent).not.toMatch(/思考.*\d+(\.\d+)?s/);
  });
});
