// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDisplayPreferencesStore } from '../../../../stores/settings/display-preferences.js';
import { TeamInstructionToolCard } from './team-instruction-tool-card.js';

beforeEach(() => {
  useDisplayPreferencesStore.setState({ toolCallsExpandedByDefault: false });
});

afterEach(cleanup);

describe('TeamInstructionToolCard', () => {
  it('reply_direct 渲染层级 / 动作 / 摘要，展开后显示完整回复与原始详情', () => {
    const { container } = render(
      <TeamInstructionToolCard
        toolName="reply_direct"
        input={{ text: '你好，这是一条直接回复' }}
        output="已直接回复用户。"
        status="completed"
      />,
    );

    expect(screen.getByText('接待层')).toBeTruthy();
    expect(screen.getByText('直接回复')).toBeTruthy();
    expect(screen.getByText('你好，这是一条直接回复')).toBeTruthy();
    expect(container.querySelector('[data-layer="reception"]')).not.toBeNull();
    expect(screen.queryByText('回复内容')).toBeNull();

    const header = screen.getByRole('button');
    expect(header.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('回复内容')).toBeTruthy();
    expect(screen.getAllByText('你好，这是一条直接回复').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('已直接回复用户。').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('原始参数与结果')).toBeTruthy();
  });

  it('失败状态自动展开并展示失败原因，而不是把用户挡在折叠行后', () => {
    render(
      <TeamInstructionToolCard
        toolName="mark_failed"
        input={{ reason: '依赖缺失无法继续' }}
        output="❌ 依赖缺失无法继续"
        status="failed"
        isError
      />,
    );

    expect(screen.getByText('已失败')).toBeTruthy();
    expect(screen.getByText('失败原因')).toBeTruthy();
    expect(screen.getAllByText('依赖缺失无法继续').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('❌ 依赖缺失无法继续').length).toBeGreaterThanOrEqual(1);
  });

  it('embedded 用于 batch 子行：隐藏折叠头并直接展示内容本体', () => {
    const { container } = render(
      <TeamInstructionToolCard
        toolName="reply_direct"
        input={{ text: '嵌入回复' }}
        output="已直接回复用户。"
        status="completed"
        embedded
      />,
    );

    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('.team-instruction-body[data-embedded="true"]')).not.toBeNull();
    expect(screen.getByText('回复内容')).toBeTruthy();
  });

  it('dispatch_package 展开后展示任务 ID / 角色 / 工具集 / 上下文', () => {
    render(
      <TeamInstructionToolCard
        toolName="dispatch_package"
        input={{
          taskId: 'T001',
          goal: '实现订单接口',
          role: 'executor',
          toolsets: ['read', 'write'],
          ownedPaths: ['src/orders.ts'],
          context: '只修改订单路由',
        }}
        output={'已派发任务 T001 给 executor（handoff=h1）\n{"handoffId":"h1"}'}
        status="completed"
      />,
    );

    expect(screen.getByText('管控层')).toBeTruthy();
    expect(screen.getByText('派发任务')).toBeTruthy();
    expect(screen.getByText('派发执行')).toBeTruthy();
    expect(screen.getByText('T001 · 实现订单接口')).toBeTruthy();

    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('任务 ID')).toBeTruthy();
    expect(screen.getByText('工具集')).toBeTruthy();
    expect(screen.getByText('read · write')).toBeTruthy();
    expect(screen.getByText('任务上下文')).toBeTruthy();
    expect(screen.getByText('只修改订单路由')).toBeTruthy();
  });

  it('待审批时自动展开并渲染审批操作条', () => {
    const onAllow = vi.fn();
    const { container } = render(
      <TeamInstructionToolCard
        toolName="submit_artifact"
        input={{ phase: 'tasks', title: '任务清单', content: '# 任务清单' }}
        output="已提交 tasks artifact"
        status="paused"
        pendingPermissionRequestId="perm-1"
        approvalActions={{
          items: [{ id: 'allow', label: '允许', primary: true, onClick: onAllow }],
          pendingLabel: '等待确认',
        }}
      />,
    );

    expect(screen.getByText('产物内容预览')).toBeTruthy();
    fireEvent.click(screen.getByText('允许'));
    expect(onAllow).toHaveBeenCalledTimes(1);
    expect(
      container
        .querySelector('[data-tool-approval-actions="true"]')
        ?.getAttribute('data-permission-request-id'),
    ).toBe('perm-1');
  });

  it('非团队专属工具名不渲染（返回 null）', () => {
    const { container } = render(
      <TeamInstructionToolCard toolName="read" input={{ filePath: 'a.ts' }} status="completed" />,
    );
    expect(container.firstChild).toBeNull();
  });
});
