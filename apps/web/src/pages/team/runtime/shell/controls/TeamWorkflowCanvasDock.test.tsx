// @vitest-environment jsdom

/**
 * TeamWorkflowCanvasDock · 数据接线集成测试
 *
 * 迁移自旧 ConversationArea「团队动态」用例：验证
 *   - 动态按当前 team 会话作用域过滤，不混入其它工作区事件
 *   - suggestedActions 在时间线里是只读标签，不是可点击按钮
 *   - 刷新恢复时 pending clarifications 会合成动态卡片
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('../../../../../stores/team/team-events.js', async () => {
  const actual = await vi.importActual('../../../../../stores/team/team-events.js');
  return {
    ...actual,
    useTeamNotificationStore: (selector: (state: { events: unknown[] }) => unknown) =>
      selector({
        events: [
          {
            type: 'session.inbound.submitted',
            sessionId: 'b-session-003',
            timestamp: Date.parse('2026-06-06T10:00:00.000Z'),
            payload: {
              blocking: true,
              reason: 'needs_clarification',
              fromSessionId: 'pm1-current',
              context: 'PM1 需要你先补充仓库与部署约束',
              questions: [
                { id: 'clarify-1', question: '仓库地址是什么？' },
                { id: 'clarify-2', question: '部署到哪里？' },
              ],
              suggestedActions: [
                { label: 'GitHub', action: 'select' },
                { label: 'Google', action: 'select' },
              ],
            },
          },
          {
            type: 'session.inbound.submitted',
            sessionId: 'other-workspace-root',
            timestamp: Date.parse('2026-06-06T10:01:00.000Z'),
            payload: {
              blocking: false,
              reason: 'needs_clarification',
              fromSessionId: 'pm1-other',
              context: '这个是其它工作区的团队动态，不应混进来',
              questions: [{ id: 'clarify-other', question: '其它会话问题' }],
            },
          },
        ],
      }),
    useClarificationStore: (selector: (state: { items: unknown[] }) => unknown) =>
      selector({ items: [] }),
  };
});

vi.mock('../../data/team-runtime-reference-data.js', () => ({
  useTeamRuntimeReferenceViewData: () => ({
    sessions: [
      { id: 'b-session-003', parentSessionId: null },
      { id: 'b-session-004', parentSessionId: null },
      { id: 'pm1-current', parentSessionId: 'b-session-003' },
      { id: 'pm1-session-1', parentSessionId: 'b-session-004' },
      { id: 'other-workspace-root', parentSessionId: null },
      { id: 'pm1-other', parentSessionId: 'other-workspace-root' },
    ],
  }),
}));

import { TeamWorkflowCanvasDock } from './TeamWorkflowCanvasDock.js';

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TeamWorkflowCanvasDock', () => {
  it('团队动态按当前会话作用域过滤，且动作标签只读展示', () => {
    render(
      <TeamWorkflowCanvasDock
        scopeSessionId="b-session-003"
        handoffs={[]}
        failedHandoffs={[]}
        selectedTeam={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /团队动态：/ }));
    const dialog = screen.getByRole('dialog', { name: '团队动态' });

    expect(within(dialog).getByText('PM1 需要你先补充仓库与部署约束')).toBeTruthy();
    expect(within(dialog).getByText('GitHub')).toBeTruthy();
    expect(within(dialog).getByText('Google')).toBeTruthy();
    expect(within(dialog).queryByText('这个是其它工作区的团队动态，不应混进来')).toBeNull();
    expect(within(dialog).queryByText('其它会话问题')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'GitHub' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Google' })).toBeNull();
  });

  it('刷新恢复时即使通知流没有 needs_clarification 事件，也会从 pending clarifications 合成动态', async () => {
    vi.doMock('../../../../../stores/team/team-events.js', async () => {
      const actual = await vi.importActual('../../../../../stores/team/team-events.js');
      return {
        ...actual,
        useTeamNotificationStore: (selector: (state: { events: unknown[] }) => unknown) =>
          selector({ events: [] }),
        useClarificationStore: (selector: (state: { items: unknown[] }) => unknown) =>
          selector({
            items: [
              {
                id: 'clarify-runtime-1',
                sessionId: 'pm1-session-1',
                fromSessionId: 'pm1-session-1',
                question: '仓库地址是什么？',
                context: '等待你补充 Git 仓库',
                createdAt: Date.parse('2026-06-06T10:05:00.000Z'),
                status: 'pending',
              },
              {
                id: 'clarify-runtime-other',
                sessionId: 'pm1-other',
                fromSessionId: 'pm1-other',
                question: '其它工作区问题',
                context: '其它工作区不应混入当前团队动态',
                createdAt: Date.parse('2026-06-06T10:06:00.000Z'),
                status: 'pending',
              },
            ],
          }),
      };
    });

    const { TeamWorkflowCanvasDock: ReimportedDock } = await import('./TeamWorkflowCanvasDock.js');
    render(
      <ReimportedDock
        scopeSessionId="b-session-004"
        handoffs={[]}
        failedHandoffs={[]}
        selectedTeam={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /团队动态：/ }));
    const dialog = screen.getByRole('dialog', { name: '团队动态' });

    expect(within(dialog).getByText('回答澄清问题')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: '回答澄清问题' })).toBeNull();
    expect(within(dialog).queryByText('其它工作区不应混入当前团队动态')).toBeNull();
    expect(within(dialog).queryByText('其它工作区问题')).toBeNull();
  });

  it('layerNodes 按当前会话作用域过滤：其它工作区的 running 节点不会撑出画布', () => {
    const { container } = render(
      <TeamWorkflowCanvasDock
        scopeSessionId="b-session-004"
        handoffs={[]}
        failedHandoffs={[]}
        selectedTeam={null}
        layerNodes={[
          {
            sessionId: 'pm1-other',
            parentSessionId: 'other-workspace-root',
            roleLayer: 'pm1',
            state: 'running',
          },
        ]}
      />,
    );

    expect(container.firstChild).toBeNull();
  });

  it('当前会话子树内的 running layerNode 会驱动画布显示并标记节点运行中', () => {
    render(
      <TeamWorkflowCanvasDock
        scopeSessionId="b-session-004"
        handoffs={[]}
        failedHandoffs={[]}
        selectedTeam={null}
        layerNodes={[
          {
            sessionId: 'pm1-session-1',
            parentSessionId: 'b-session-004',
            roleLayer: 'pm1',
            state: 'running',
          },
        ]}
      />,
    );

    expect(screen.getByRole('button', { name: '规划层，运行中，点击查看详情' })).toBeTruthy();
  });

  it('实时动态为空时用 handoff 快照兜底出 ticker 与团队动态入口', () => {
    render(
      <TeamWorkflowCanvasDock
        scopeSessionId="b-session-004"
        handoffs={[
          {
            id: 'h-1',
            state: 'failed',
            fromRoleLayer: 'reception',
            toRoleLayer: 'pm1',
            failureReason: '规划输出为空',
            updatedAt: Date.now(),
          },
        ]}
        failedHandoffs={[]}
        selectedTeam={null}
      />,
    );

    expect(screen.getByRole('button', { name: '团队动态：1 条动态' })).toBeTruthy();
    expect(screen.getByText('交接失败 · 规划输出为空')).toBeTruthy();
  });

  it('scopeSessionId 为空且无 handoff 时不渲染', () => {
    const { container } = render(
      <TeamWorkflowCanvasDock
        scopeSessionId={null}
        handoffs={[]}
        failedHandoffs={[]}
        selectedTeam={null}
      />,
    );

    expect(container.firstChild).toBeNull();
  });
});
