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

describe('TeamConversationViewTopBar · topBar 覆盖语义', () => {
  it('topBar=null 时显式隐藏默认顶栏（只读嵌入场景）', () => {
    const { container } = renderTopBar({ topBar: null });
    expect(container.firstChild).toBeNull();
  });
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

  it('showViewModeToggle=false 时隐藏视图切换（外层顶栏已接管），待处理 chip 仍保留', () => {
    renderTopBar({ showViewModeToggle: false, activePendingPermissionCount: 2 });
    expect(screen.queryByRole('button', { name: '单栏视图' })).toBeNull();
    expect(screen.queryByRole('button', { name: '分层并排视图' })).toBeNull();
    expect(screen.getByRole('button', { name: '查看待处理交互' })).toBeTruthy();
  });

  it('showCurrentStateCard=false 时顶栏不再渲染当前步骤与卡点卡（已移到 composer footer）', () => {
    renderTopBar({
      showCurrentStateCard: false,
      currentState: {
        tone: 'failed',
        headline: '规划层任务执行失败',
        note: null,
        reason: '生成超时',
        nextStep: null,
        stageIndex: 1,
        stageCount: 6,
        stages: [],
        pendingClarificationCount: 0,
      },
    });
    expect(screen.queryByTestId('team-current-state-card')).toBeNull();
  });

  it('showCurrentStateCard=false 且等待交互时仍保留顶栏操作区（chip / 视图切换）', () => {
    renderTopBar({
      roleLayer: 'reception',
      showCurrentStateCard: false,
      activePendingPermissionCount: 1,
      currentState: {
        tone: 'waiting',
        headline: '等待你回答澄清问题',
        note: null,
        reason: null,
        nextStep: null,
        stageIndex: 1,
        stageCount: 6,
        stages: [],
        pendingClarificationCount: 1,
      },
    });
    expect(screen.queryByTestId('team-current-state-card')).toBeNull();
    expect(screen.getByTestId('team-top-bar-actions-only')).toBeTruthy();
    expect(screen.getByRole('button', { name: '查看待处理交互' })).toBeTruthy();
  });

  it('runStateActions 渲染在接待层状态横幅右侧（手机端暂停 / 恢复入口）', () => {
    renderTopBar({
      roleLayer: 'reception',
      sessionStateStatus: 'running',
      runStateActions: <button type="button">暂停全部</button>,
    });
    expect(screen.getByRole('button', { name: '暂停全部' })).toBeTruthy();
  });

  it('runStateActions 也渲染在非接待层子状态进度条右侧', () => {
    renderTopBar({
      roleLayer: 'pm1',
      sessionStateStatus: 'running',
      runStateActions: <button type="button">暂停全部</button>,
    });
    expect(screen.getByRole('button', { name: '暂停全部' })).toBeTruthy();
  });

  it('等待态自动压成单行（compact），隐藏原因 / 下一步 / 阶段进度，保留回答入口', () => {
    renderTopBar({
      roleLayer: 'reception',
      currentState: {
        tone: 'waiting',
        headline: '等待你回答澄清',
        note: '规划层需要你的补充信息',
        reason: '「导出格式选哪个？」',
        nextStep: '在输入框上方「需要你回答」面板选择答案即可，提交后团队会自动继续。',
        stageIndex: 2,
        stageCount: 6,
        stages: [],
        pendingClarificationCount: 1,
      },
    });

    const card = screen.getByTestId('team-current-state-card');
    expect(card.getAttribute('data-compact')).toBe('true');
    expect(screen.queryByText('「导出格式选哪个？」')).toBeNull();
    expect(screen.queryByText(/下一步：/)).toBeNull();
    expect(screen.getByRole('button', { name: '回答澄清 1' })).toBeTruthy();
  });
});
