// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useDisplayPreferencesStore } from './display-preferences.js';
import { useToolExpandDefault } from './use-tool-expand-default.js';

const BASE_OVERRIDES = {
  bash: false,
  fileEdit: true,
  fileRead: false,
  mcp: false,
  skill: false,
  web: false,
  batch: false,
  other: false,
} as const;

describe('useToolExpandDefault', () => {
  beforeEach(() => {
    useDisplayPreferencesStore.setState({
      // 逐用例显式复位：`never-collapse` 会覆盖下面所有细项，漏复位就会串味。
      executionTraceMode: 'collapse-after-answer',
      toolCallsExpandedByDefault: false,
      toolExpandedOverrides: { ...BASE_OVERRIDES },
    });
  });

  it('文件编辑 / 写入默认展开（对齐参考实现 opencode 的文件卡）', () => {
    const { result } = renderHook(() => useToolExpandDefault());

    expect(result.current('edit')).toBe(true);
    expect(result.current('write')).toBe(true);
    expect(result.current('patch')).toBe(true);
    expect(result.current('multi_edit')).toBe(true);
  });

  it('显式关闭 fileEdit 类别后不再默认展开', () => {
    useDisplayPreferencesStore.setState((s) => ({
      toolExpandedOverrides: { ...s.toolExpandedOverrides, fileEdit: false },
    }));

    const { result } = renderHook(() => useToolExpandDefault());

    expect(result.current('edit')).toBe(false);
  });

  it('其余类别仍受全局开关 + 类别开关控制', () => {
    const { result } = renderHook(() => useToolExpandDefault());

    expect(result.current('bash')).toBe(false);

    act(() => {
      useDisplayPreferencesStore.setState({ toolCallsExpandedByDefault: true });
    });
    expect(result.current('bash')).toBe(false);

    act(() => {
      useDisplayPreferencesStore.setState((s) => ({
        toolExpandedOverrides: { ...s.toolExpandedOverrides, bash: true },
      }));
    });
    expect(result.current('bash')).toBe(true);
  });

  /**
   * 「完全不折叠」是**过程级总策略**，档位名要求「过程与卡片一并展开」。
   * 若它不覆盖细项，用户选了该档却看到一行行折叠的卡片，档位名与行为就是矛盾的。
   */
  it('「完全不折叠」档强制展开所有类别，覆盖全局开关与类别开关', () => {
    useDisplayPreferencesStore.setState({
      executionTraceMode: 'never-collapse',
      toolCallsExpandedByDefault: false,
      toolExpandedOverrides: { ...BASE_OVERRIDES, fileEdit: false, bash: false },
    });

    const { result } = renderHook(() => useToolExpandDefault());

    // bash：全局关 + 类别关 → 平时折叠，此档必须展开
    expect(result.current('bash')).toBe(true);
    // fileEdit：连「文件编辑默认展开」被显式关闭后也要展开
    expect(result.current('edit')).toBe(true);
    // 其它类别同样不受细项约束
    expect(result.current('read')).toBe(true);
    expect(result.current('websearch')).toBe(true);
  });

  it('切回其它档后立刻恢复细项判定（档位不残留）', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'never-collapse' });
    const { result } = renderHook(() => useToolExpandDefault());
    expect(result.current('bash')).toBe(true);

    act(() => {
      useDisplayPreferencesStore.setState({
        executionTraceMode: 'collapse-always',
        toolCallsExpandedByDefault: false,
        toolExpandedOverrides: { ...BASE_OVERRIDES, bash: false },
      });
    });

    expect(result.current('bash')).toBe(false);
    // fileEdit 的「默认展开」细项在非 never-collapse 档仍然生效
    expect(result.current('edit')).toBe(true);
  });
});
