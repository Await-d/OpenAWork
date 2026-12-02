// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useToolCallExpandState } from './use-tool-call-expand-state.js';

/**
 * 展开态的四个输入源各自的边界。
 *
 * 这里最关键的是「偏好变化后已挂载的卡片要跟随」（第 1、2 条）：`shouldExpandByDefault`
 * 来自设置里的档位，用户切到「完全不折叠」时期望**立刻**看到全展开，而不是等组件重挂。
 * 旧实现只在 `shouldAutoExpand` 为真时才 `setExpanded(true)`，`false → true` 这条路
 * 完全没人处理，现场表现就是「选了『完全不折叠』没有任何反应」。
 */
describe('useToolCallExpandState', () => {
  it('偏好从 false 变 true 时展开已挂载的卡片', () => {
    const { result, rerender } = renderHook(
      (props: { shouldExpandByDefault: boolean }) =>
        useToolCallExpandState({
          shouldAutoExpand: false,
          shouldExpandByDefault: props.shouldExpandByDefault,
        }),
      { initialProps: { shouldExpandByDefault: false } },
    );

    expect(result.current[0]).toBe(false);

    rerender({ shouldExpandByDefault: true });

    expect(result.current[0]).toBe(true);
  });

  it('偏好从 true 变 false 时收起（切走「完全不折叠」不留展开残留）', () => {
    const { result, rerender } = renderHook(
      (props: { shouldExpandByDefault: boolean }) =>
        useToolCallExpandState({
          shouldAutoExpand: false,
          shouldExpandByDefault: props.shouldExpandByDefault,
        }),
      { initialProps: { shouldExpandByDefault: true } },
    );

    expect(result.current[0]).toBe(true);

    rerender({ shouldExpandByDefault: false });

    expect(result.current[0]).toBe(false);
  });

  it('用户手动收起后保持收起，直到偏好本身发生变化', () => {
    const { result, rerender } = renderHook(
      (props: { shouldExpandByDefault: boolean }) =>
        useToolCallExpandState({
          shouldAutoExpand: false,
          shouldExpandByDefault: props.shouldExpandByDefault,
        }),
      { initialProps: { shouldExpandByDefault: true } },
    );

    act(() => {
      result.current[1]();
    });
    expect(result.current[0]).toBe(false);

    // 偏好没有变化：不该被「纠正」回展开。
    rerender({ shouldExpandByDefault: true });
    expect(result.current[0]).toBe(false);

    // 偏好变成 false 再变回 true：每次变化都按新偏好重设（换档丢弃手动覆盖，
    // 与 `useExecutionTraceCollapse` 的 `setOverride(null)` 同口径）。
    rerender({ shouldExpandByDefault: false });
    expect(result.current[0]).toBe(false);
    rerender({ shouldExpandByDefault: true });
    expect(result.current[0]).toBe(true);
  });

  it('偏好改成折叠时，正在运行的卡片仍强制展开', () => {
    const { result, rerender } = renderHook(
      (props: { shouldExpandByDefault: boolean }) =>
        useToolCallExpandState({
          shouldAutoExpand: true,
          shouldExpandByDefault: props.shouldExpandByDefault,
        }),
      { initialProps: { shouldExpandByDefault: true } },
    );

    rerender({ shouldExpandByDefault: false });

    expect(result.current[0]).toBe(true);
  });

  it('自动展开期间恒展开，自动状态结束后回到偏好值', () => {
    const { result, rerender } = renderHook(
      (props: { shouldAutoExpand: boolean; shouldExpandByDefault: boolean }) =>
        useToolCallExpandState({
          shouldAutoExpand: props.shouldAutoExpand,
          shouldExpandByDefault: props.shouldExpandByDefault,
        }),
      { initialProps: { shouldAutoExpand: false, shouldExpandByDefault: false } },
    );

    expect(result.current[0]).toBe(false);

    // 运行中：强制展开。
    rerender({ shouldAutoExpand: true, shouldExpandByDefault: false });
    expect(result.current[0]).toBe(true);

    // 跑完了：偏好仍是折叠 → 收回去。
    rerender({ shouldAutoExpand: false, shouldExpandByDefault: false });
    expect(result.current[0]).toBe(false);
  });

  it('自动展开结束后若偏好为展开，保持展开', () => {
    const { result, rerender } = renderHook(
      (props: { shouldAutoExpand: boolean }) =>
        useToolCallExpandState({
          shouldAutoExpand: props.shouldAutoExpand,
          shouldExpandByDefault: true,
        }),
      { initialProps: { shouldAutoExpand: true } },
    );

    expect(result.current[0]).toBe(true);

    rerender({ shouldAutoExpand: false });

    expect(result.current[0]).toBe(true);
  });

  it('canExpand 为 false 时恒折叠，连偏好也不生效', () => {
    const { result } = renderHook(() =>
      useToolCallExpandState({
        canExpand: false,
        shouldAutoExpand: true,
        shouldExpandByDefault: true,
      }),
    );

    expect(result.current[0]).toBe(false);
  });

  it('初值同时尊重自动展开与偏好（首帧不闪）', () => {
    const autoOnly = renderHook(() =>
      useToolCallExpandState({ shouldAutoExpand: true, shouldExpandByDefault: false }),
    );
    expect(autoOnly.result.current[0]).toBe(true);

    const prefOnly = renderHook(() =>
      useToolCallExpandState({ shouldAutoExpand: false, shouldExpandByDefault: true }),
    );
    expect(prefOnly.result.current[0]).toBe(true);
  });
});
