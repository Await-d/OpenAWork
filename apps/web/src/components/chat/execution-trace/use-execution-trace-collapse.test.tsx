// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import {
  resolveExecutionTraceExpanded,
  useExecutionTraceCollapse,
  type UseExecutionTraceCollapseInput,
} from './use-execution-trace-collapse.js';

afterEach(() => {
  cleanup();
});

function renderCollapse(input: UseExecutionTraceCollapseInput) {
  return renderHook((props: UseExecutionTraceCollapseInput) => useExecutionTraceCollapse(props), {
    initialProps: input,
  });
}

describe('resolveExecutionTraceExpanded', () => {
  test('完全不折叠恒为展开', () => {
    expect(resolveExecutionTraceExpanded('never-collapse', true)).toBe(true);
    expect(resolveExecutionTraceExpanded('never-collapse', false)).toBe(true);
  });

  test('回答完成后折叠跟随回合状态', () => {
    expect(resolveExecutionTraceExpanded('collapse-after-answer', true)).toBe(true);
    expect(resolveExecutionTraceExpanded('collapse-after-answer', false)).toBe(false);
  });

  test('过程折叠恒为收起', () => {
    expect(resolveExecutionTraceExpanded('collapse-always', true)).toBe(false);
    expect(resolveExecutionTraceExpanded('collapse-always', false)).toBe(false);
  });

  test('简洁档恒为收起：紧凑来自展开体按同类再聚，而不是默认铺开', () => {
    expect(resolveExecutionTraceExpanded('minimal', true)).toBe(false);
    expect(resolveExecutionTraceExpanded('minimal', false)).toBe(false);
  });
});

describe('useExecutionTraceCollapse', () => {
  test('完全不折叠不渲染折叠头（展开态由调用方平铺）', () => {
    const { result } = renderCollapse({
      mode: 'never-collapse',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: false,
    });

    expect(result.current.showHeader).toBe(false);
    expect(result.current.expanded).toBe(true);
  });

  test('单项段不渲染折叠头（避免折叠头套折叠头）', () => {
    const { result } = renderCollapse({
      mode: 'collapse-always',
      collapsible: false,
      turnActive: false,
      hasForcedVisible: false,
    });

    expect(result.current.showHeader).toBe(false);
  });

  test('回答完成后折叠：回合进行中展开、结束后收起', () => {
    const { result, rerender } = renderCollapse({
      mode: 'collapse-after-answer',
      collapsible: true,
      turnActive: true,
      hasForcedVisible: false,
    });

    expect(result.current.expanded).toBe(true);

    rerender({
      mode: 'collapse-after-answer',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: false,
    });

    expect(result.current.expanded).toBe(false);
  });

  test('用户手动展开后，回合结束不再折回', () => {
    const { result, rerender } = renderCollapse({
      mode: 'collapse-after-answer',
      collapsible: true,
      turnActive: true,
      hasForcedVisible: false,
    });

    act(() => {
      result.current.toggle();
    });
    expect(result.current.expanded).toBe(false);

    act(() => {
      result.current.toggle();
    });
    expect(result.current.expanded).toBe(true);

    rerender({
      mode: 'collapse-after-answer',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: false,
    });

    // 手动展开优先于「回合结束自动折叠」
    expect(result.current.expanded).toBe(true);
  });

  test('存在必须可见项时强制展开且折叠头不可交互', () => {
    const { result } = renderCollapse({
      mode: 'collapse-always',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: true,
    });

    expect(result.current.expanded).toBe(true);
    expect(result.current.showHeader).toBe(true);
    expect(result.current.interactive).toBe(false);
  });

  test('必须可见项结算后回到档位默认态', () => {
    const { result, rerender } = renderCollapse({
      mode: 'collapse-always',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: true,
    });

    expect(result.current.expanded).toBe(true);

    rerender({
      mode: 'collapse-always',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: false,
    });

    expect(result.current.expanded).toBe(false);
    expect(result.current.interactive).toBe(true);
  });

  test('简洁档与「过程折叠」同档：渲染折叠头且默认收起', () => {
    const { result } = renderCollapse({
      mode: 'minimal',
      collapsible: true,
      turnActive: true,
      hasForcedVisible: false,
    });

    expect(result.current.showHeader).toBe(true);
    expect(result.current.interactive).toBe(true);
    expect(result.current.expanded).toBe(false);
  });

  test('简洁档的单项段仍不渲染折叠头（避免折叠头套折叠头）', () => {
    const { result } = renderCollapse({
      mode: 'minimal',
      collapsible: false,
      turnActive: false,
      hasForcedVisible: false,
    });

    expect(result.current.showHeader).toBe(false);
  });

  test('简洁档的必须可见项强制展开且折叠头不可交互（否则用户点不到批准）', () => {
    const { result } = renderCollapse({
      mode: 'minimal',
      collapsible: true,
      turnActive: true,
      hasForcedVisible: true,
    });

    expect(result.current.expanded).toBe(true);
    expect(result.current.interactive).toBe(false);
  });

  test('切换档位重置手动覆盖', () => {
    const { result, rerender } = renderCollapse({
      mode: 'collapse-after-answer',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: false,
    });

    expect(result.current.expanded).toBe(false);

    act(() => {
      result.current.toggle();
    });
    expect(result.current.expanded).toBe(true);

    rerender({
      mode: 'collapse-always',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: false,
    });

    // 换档后必须立刻体现新档，而不是被上一档的手动覆盖压住
    expect(result.current.expanded).toBe(false);
  });

  test('完全不折叠档切换后仍不渲染折叠头', () => {
    const { result, rerender } = renderCollapse({
      mode: 'collapse-always',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: false,
    });

    expect(result.current.showHeader).toBe(true);

    rerender({
      mode: 'never-collapse',
      collapsible: true,
      turnActive: false,
      hasForcedVisible: false,
    });

    expect(result.current.showHeader).toBe(false);
    expect(result.current.expanded).toBe(true);
  });
});
