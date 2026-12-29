// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
import { TeamPlanningProgressCard } from './TeamPlanningProgressCard.js';
import { TeamMultiLayerCardWall } from './TeamMultiLayerCardWall.js';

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
    expect(banner.textContent).toMatch(/模型重试等待中（\d+ 秒后开始第 2 次模型调用）/);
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

  it('TeamPlanningProgressCard 展示层级/阶段/尝试次数/耗时/心跳/模型/最近输出与完整会话入口', () => {
    const now = Date.now();
    const onOpenSession = vi.fn();
    render(
      <TeamPlanningProgressCard
        progress={{
          handoffId: 'h1',
          fromSessionId: 'root',
          sessionId: 'pm1',
          layer: 'pm1',
          stage: 'plan',
          stageLabel: '生成方案 Plan',
          status: 'calling',
          attempt: 1,
          stageStartedAt: now - 120_000,
          attemptStartedAt: now - 120_000,
          heartbeatAt: now - 3_000,
          updatedAt: now,
        }}
        now={now}
        modelLabel="deepseek-v4.1-flash"
        latestMessagePreview="已生成 spec：功能规格草稿"
        onOpenSession={onOpenSession}
      />,
    );
    const card = screen.getByLabelText('上游规划进度');
    expect(card.textContent).toContain('规划层 · 上游规划中');
    expect(card.textContent).toContain('正在调用规划模型「生成方案 Plan」');
    expect(card.textContent).toContain('第 1 次模型调用');
    expect(card.textContent).toContain('阶段耗时 2 分钟');
    expect(card.textContent).toContain('最近心跳 3 秒前');
    expect(card.textContent).toContain('模型：deepseek-v4.1-flash');
    expect(card.textContent).toContain('该层最近输出：已生成 spec：功能规格草稿');
    fireEvent.click(screen.getByRole('button', { name: '查看该层完整对话' }));
    expect(onOpenSession).toHaveBeenCalledWith('pm1');
  });

  it('TeamPlanningProgressCard 在重试等待时展示倒计时与原因', () => {
    const now = Date.now();
    render(
      <TeamPlanningProgressCard
        progress={{
          handoffId: 'h1',
          fromSessionId: 'root',
          sessionId: 'pm1',
          layer: 'pm1',
          stage: 'plan',
          stageLabel: '生成方案 Plan',
          status: 'retrying',
          attempt: 1,
          stageStartedAt: now - 30_000,
          attemptStartedAt: now - 30_000,
          heartbeatAt: now - 2_000,
          retryAt: now + 10_000,
          retryDelayMs: 10_000,
          reason: 'Provider is overloaded',
          updatedAt: now,
        }}
        now={now}
      />,
    );
    const card = screen.getByLabelText('上游规划进度');
    expect(card.textContent).toContain('规划层 · 等待重试');
    expect(card.textContent).toMatch(/10 秒后开始/);
    expect(card.textContent).toContain('原因：Provider is overloaded');
  });

  it('卡片墙在规划层卡片上展示上游规划阶段与心跳', () => {
    seedTeamTree();
    publishProgress();
    render(
      <TeamMultiLayerCardWall
        layers={[
          {
            layer: 'pm1',
            messages: [],
            sessionIds: ['pm1'],
            isActive: false,
            displayName: '产品规划师',
            lifecycle: 'running',
          },
        ]}
      />,
    );
    const card = screen.getByLabelText('产品规划师 的对话窗口');
    expect(card.textContent).toContain('上游规划中');
    expect(card.textContent).toContain('正在调用规划模型「生成方案 Plan」');
    expect(card.textContent).toContain('第 1 次模型调用');
    expect(card.textContent).toContain('最近心跳');
  });
});
