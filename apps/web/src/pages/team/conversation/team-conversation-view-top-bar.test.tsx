// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamConversationViewTopBar } from './team-conversation-view-top-bar.js';

function renderTopBar(overrides: Partial<Parameters<typeof TeamConversationViewTopBar>[0]> = {}) {
  return render(
    <TeamConversationViewTopBar
      activePendingPermissionCount={0}
      clarificationPendingCount={0}
      classicWorkbench={false}
      diagnostics={undefined}
      dualDisabled={false}
      multiLayerMode="cards"
      onFocusPendingInteraction={vi.fn()}
      onMultiLayerModeChange={vi.fn()}
      onViewModeChange={vi.fn()}
      roleLayer="pm1"
      sessionId="session-1"
      sessionStateStatus="running"
      substate={null}
      viewMode="single"
      {...overrides}
    />,
  );
}

afterEach(() => {
  cleanup();
});

describe('TeamConversationViewTopBar · compact 嵌入模式', () => {
  it('compact 时隐藏单栏 / 分层并排切换，只保留主对话', () => {
    renderTopBar({ compact: true });
    expect(screen.queryByRole('button', { name: '单栏视图' })).toBeNull();
    expect(screen.queryByRole('button', { name: '分层并排视图' })).toBeNull();
  });

  it('compact 时待处理交互 chip 仍保留', () => {
    renderTopBar({ compact: true, activePendingPermissionCount: 2 });
    expect(screen.getByRole('button', { name: '查看待处理交互' })).toBeTruthy();
    expect(screen.getByText('审批 2')).toBeTruthy();
  });

  it('非 compact 时仍渲染视图切换', () => {
    renderTopBar();
    expect(screen.getByRole('button', { name: '单栏视图' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '分层并排视图' })).toBeTruthy();
  });
});
