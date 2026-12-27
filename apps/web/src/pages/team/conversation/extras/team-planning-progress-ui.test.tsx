// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  dispatchTeamEvent,
  useHandoffStore,
  useLayerStore,
  useTeamEventsConnectionStore,
  useTeamNotificationStore,
  useTeamPlanningProgressStore,
} from '../../../../stores/team/team-events.js';
import { TeamRunStateBanner } from './TeamRunStateBanner.js';
import { TeamSubstateProgressBar } from './TeamSubstateProgressBar.js';

function seedTeamTree(): void {
  useLayerStore.setState({
    nodes: new Map([
      [
        'root',
        {
          sessionId: 'root',
          parentSessionId: null,
          roleLayer: 'reception',
          state: 'idle',
        },
      ],
      [
        'pm1',
        {
          sessionId: 'pm1',
          parentSessionId: 'root',
          roleLayer: 'pm1',
          state: 'idle',
        },
      ],
    ]),
  });
  useHandoffStore.setState({
    handoffs: new Map([
      [
        'h1',
        {
          id: 'h1',
          state: 'running',
          fromRoleLayer: 'reception',
          toRoleLayer: 'pm1',
          fromSessionId: 'root',
          toSessionId: 'pm1',
          sessionId: 'pm1',
          updatedAt: Date.now(),
        },
      ],
    ]),
  });
}

function publishProgress(overrides: Record<string, unknown> = {}): void {
  const now = Date.now();
  dispatchTeamEvent({
    type: 'planning.progress',
    taskId: 'h1',
    sessionId: 'pm1',
    layer: 'pm1',
    timestamp: now,
    payload: {
      active: true,
      handoffId: 'h1',
      fromSessionId: 'root',
      sessionId: 'pm1',
      layer: 'pm1',
      stage: 'plan',
      stageLabel: '生成方案 Plan',
      status: 'calling',
      attempt: 1,
      stageStartedAt: now - 2_000,
      attemptStartedAt: now - 2_000,
      heartbeatAt: now,
      updatedAt: now,
      ...overrides,
    },
  });
}

afterEach(() => {
  cleanup();
  useTeamPlanningProgressStore.getState().clear();
  useTeamNotificationStore.setState({ events: [] });
  useHandoffStore.setState({ handoffs: new Map() });
  useLayerStore.setState({ nodes: new Map() });
  useTeamEventsConnectionStore.setState({ state: 'connected' as never });
});

describe('规划模型进度展示', () => {
  it('TeamRunStateBanner 在接待层展示当前规划阶段、模型请求中与心跳', () => {
    seedTeamTree();
    publishProgress();
    render(<TeamRunStateBanner sessionId="root" receptionStateStatus="running" />);
    const banner = screen.getByRole('status', { name: '团队运行状态' });
    expect(banner.textContent).toContain('团队运行中');
    expect(banner.textContent).toContain('正在调用规划模型「生成方案 Plan」');
    expect(banner.textContent).toContain('模型请求中');
    expect(banner.textContent).toContain('最近心跳');
  });

  it('重试等待时展示倒计时与原因', () => {
    seedTeamTree();
    const now = Date.now();
    publishProgress({
      status: 'retrying',
      attempt: 1,
      retryAt: now + 10_000,
      retryDelayMs: 10_000,
      reason: 'Provider is overloaded',
    });
    render(<TeamRunStateBanner sessionId="root" receptionStateStatus="running" />);
    const banner = screen.getByRole('status', { name: '团队运行状态' });
    expect(banner.textContent).toMatch(/模型重试等待中（\d+ 秒后开始第 2 次）/);
    expect(banner.textContent).toContain('原因：Provider is overloaded');
  });

  it('TeamSubstateProgressBar 在规划层会话展示进度摘要', () => {
    seedTeamTree();
    publishProgress();
    render(
      <TeamSubstateProgressBar
        roleLayer="pm1"
        substate="drafting_plan"
        stateStatus="idle"
        sessionId="pm1"
      />,
    );
    const bar = screen.getByLabelText('会话进度');
    expect(bar.textContent).toContain('正在调用规划模型「生成方案 Plan」');
  });
});
