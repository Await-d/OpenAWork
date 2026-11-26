// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { SessionRunStateBar } from './session-run-state-bar.js';

afterEach(() => {
  cleanup();
});

describe('SessionRunStateBar', () => {
  it('上游流诊断摘要不进入用户界面：仅 running + 摘要时不渲染状态条', () => {
    const { container } = render(
      <SessionRunStateBar
        status="running"
        latestUpstreamSummary={{
          stopReason: 'end_turn',
          textDeltaCount: 6,
          reasoningDeltaCount: 2,
          toolCallDeltaCount: 1,
          sawDone: true,
          sawError: false,
          stalled: false,
        }}
      />,
    );

    // 「流摘要 文本 / 思考 / 工具 / done」是诊断计数，不得作为渲染理由：
    // 它曾让一条旧回合的 done 摘要把状态条常驻在界面上，读起来像「跑完了还在运行中」。
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText(/流摘要/)).toBeNull();
  });

  it('纯 running 且无附加信息时不渲染状态条(避免与 composer 提示重复)', () => {
    const { container } = render(<SessionRunStateBar status="running" />);

    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('chat-session-runtime-status')).toBeNull();
  });

  it('在有待审批权限时展示「等待审批」而非「持续运行中」', () => {
    render(<SessionRunStateBar status="running" pendingPermissionsCount={1} />);

    expect(screen.getByText('会话等待审批')).toBeTruthy();
    expect(screen.queryAllByText(/持续运行中/)).toHaveLength(0);
  });

  it('在有待回答问题且无待审批权限时展示「等待回答」', () => {
    render(<SessionRunStateBar status="running" pendingQuestionsCount={1} />);

    expect(screen.getByText('会话等待回答')).toBeTruthy();
  });

  it('在重新接入且无待办交互时展示「恢复中」而非「持续运行中」', () => {
    render(<SessionRunStateBar status="running" reconnecting />);

    expect(screen.getByText('会话恢复中')).toBeTruthy();
    expect(screen.queryAllByText(/持续运行中/)).toHaveLength(0);
  });

  it('在上一轮因权限暂停中断、正在继续同一次回答时展示「继续中」而非「恢复中」', () => {
    render(
      <SessionRunStateBar
        status="running"
        latestUpstreamSummary={{
          stopReason: 'tool_permission',
          textDeltaCount: 0,
          reasoningDeltaCount: 0,
          toolCallDeltaCount: 1,
          sawDone: true,
          sawError: false,
          stalled: false,
        }}
      />,
    );

    expect(screen.getByText('会话继续中')).toBeTruthy();
    expect(screen.queryAllByText(/持续运行中/)).toHaveLength(0);
    expect(screen.queryAllByText(/会话恢复中/)).toHaveLength(0);
  });

  it('在待审批权限、重连与权限续跑信号同时存在时，待审批优先展示「等待审批」', () => {
    render(
      <SessionRunStateBar
        status="running"
        pendingPermissionsCount={1}
        reconnecting
        latestUpstreamSummary={{
          stopReason: 'tool_permission',
          textDeltaCount: 0,
          reasoningDeltaCount: 0,
          toolCallDeltaCount: 1,
          sawDone: true,
          sawError: false,
          stalled: false,
        }}
      />,
    );

    expect(screen.getByText('会话等待审批')).toBeTruthy();
  });

  it('staleRunning 时纯 running 也渲染状态条，并展示可点击的「重新同步」按钮', () => {
    const onResync = vi.fn();
    render(<SessionRunStateBar status="running" staleRunning onResync={onResync} />);

    // 纯 running 本会被去重逻辑隐藏；staleRunning 是例外（状态条承载唯一恢复入口）。
    expect(screen.getByTestId('chat-session-runtime-status')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重新同步' }));
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('未 stale 或缺少回调时不展示「重新同步」按钮', () => {
    // 必须让状态条**真的渲染**才能证明「按钮受 stale 控制」：running + 无附加信息
    // 会被去重逻辑整块隐藏，断言会退化成「什么都没渲染」的平凡通过。paused 相位
    // 不在去重范围内，是稳定可渲染的状态。
    const { unmount } = render(<SessionRunStateBar status="paused" onResync={() => undefined} />);

    expect(screen.getByTestId('chat-session-runtime-status')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重新同步' })).toBeNull();
    unmount();

    render(<SessionRunStateBar status="running" staleRunning />);
    expect(screen.queryByRole('button', { name: '重新同步' })).toBeNull();
  });
});
