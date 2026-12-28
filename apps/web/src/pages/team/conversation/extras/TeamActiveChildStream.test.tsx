// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import type { LayerNode } from '../../../../stores/team/team-events.js';
import { TeamActiveChildStream, resolveActiveChildSessionIds } from './TeamActiveChildStream.js';

function node(overrides: Partial<LayerNode>): LayerNode {
  return {
    sessionId: 'child-1',
    roleLayer: 'executor',
    parentSessionId: 'root',
    state: 'running',
    ...overrides,
  };
}

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    role: 'assistant',
    content: '',
    createdAt: Date.now(),
    ...overrides,
  } as ChatMessage;
}

afterEach(() => {
  cleanup();
});

describe('TeamActiveChildStream', () => {
  it('展示活跃子会话的流式输出与角色身份', async () => {
    render(
      <TeamActiveChildStream
        visible
        layerNodes={new Map([['child-1', node({ displayName: '后端开发者' })]])}
        childSessions={[
          {
            id: 'child-1',
            role_layer: 'executor',
            displayName: '后端开发者',
            messages: [message({ id: 'streaming:child-1', content: '正在实现归档页接口' })],
          },
        ]}
      />,
    );

    const panel = screen.getByTestId('team-active-child-stream');
    expect(panel.getAttribute('data-session-id')).toBe('child-1');
    expect(panel.textContent).toContain('执行层 · 后端开发者');
    expect(panel.textContent).toContain('正在实时输出');
    expect(await screen.findByText(/正在实现归档页接口/)).toBeTruthy();
  });

  it('运行中但尚无 token 时显示执行中与最近一条进展', () => {
    render(
      <TeamActiveChildStream
        visible
        layerNodes={new Map([['child-1', node({ displayName: 'DevOps 工程师' })]])}
        childSessions={[
          {
            id: 'child-1',
            role_layer: 'executor',
            messages: [message({ id: 'm-old', content: '正在检查 Docker 配置' })],
          },
        ]}
      />,
    );

    const panel = screen.getByTestId('team-active-child-stream');
    expect(panel.textContent).toContain('正在执行');
    expect(panel.textContent).toContain('正在检查 Docker 配置');
  });

  it('主对话自己流式输出或没有活跃子会话时不渲染', () => {
    const { container, rerender } = render(
      <TeamActiveChildStream
        visible={false}
        layerNodes={new Map([['child-1', node({})]])}
        childSessions={[
          {
            id: 'child-1',
            role_layer: 'executor',
            messages: [message({ id: 'streaming:child-1', content: '流式内容' })],
          },
        ]}
      />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <TeamActiveChildStream
        visible
        layerNodes={new Map()}
        childSessions={[
          {
            id: 'child-1',
            role_layer: 'executor',
            messages: [message({ id: 'm-done', content: '已结束' })],
          },
        ]}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('多个并行子会话可切换查看，并支持收起/展开', () => {
    const onOpenSession = vi.fn();
    render(
      <TeamActiveChildStream
        visible
        onOpenSession={onOpenSession}
        layerNodes={
          new Map([
            ['child-1', node({ sessionId: 'child-1', displayName: '后端开发者', updatedAt: 200 })],
            [
              'child-2',
              node({
                sessionId: 'child-2',
                roleLayer: 'reviewer',
                displayName: '安全评审员',
                updatedAt: 100,
              }),
            ],
          ])
        }
        childSessions={[
          {
            id: 'child-1',
            role_layer: 'executor',
            displayName: '后端开发者',
            messages: [message({ id: 'streaming:child-1', content: '正在实现归档页接口' })],
          },
          {
            id: 'child-2',
            role_layer: 'reviewer',
            displayName: '安全评审员',
            messages: [message({ id: 'm-old-review', content: '审查权限模型' })],
          },
        ]}
      />,
    );

    const panel = screen.getByTestId('team-active-child-stream');
    expect(panel.getAttribute('data-session-id')).toBe('child-1');
    expect(panel.textContent).toContain('另有 1 个运行中');

    const switcher = screen.getByTestId('team-active-child-stream-switcher');
    const buttons = within(switcher).getAllByRole('button');
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(buttons[1]?.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: /评审层 · 安全评审员/ }));
    expect(panel.getAttribute('data-session-id')).toBe('child-2');
    expect(panel.textContent).toContain('评审层 · 安全评审员');
    expect(panel.textContent).toContain('正在执行');
    expect(panel.textContent).toContain('审查权限模型');

    fireEvent.click(screen.getByRole('button', { name: '收起实时执行流' }));
    expect(panel.getAttribute('data-collapsed')).toBe('true');
    expect(screen.queryByTestId('team-active-child-stream-switcher')).toBeNull();
    expect(panel.textContent).not.toContain('审查权限模型');

    fireEvent.click(screen.getByRole('button', { name: '展开实时执行流' }));
    expect(panel.getAttribute('data-collapsed')).toBe('false');
    expect(panel.textContent).toContain('审查权限模型');

    fireEvent.click(screen.getByRole('button', { name: '完整会话' }));
    expect(onOpenSession).toHaveBeenCalledWith('child-2');
  });

  it('受控选中：selectedSessionId 决定当前选中项，点击切换回调 onSelectSession', () => {
    const onSelectSession = vi.fn();
    const layerNodes = new Map([
      ['child-1', node({ sessionId: 'child-1', displayName: '后端开发者', updatedAt: 200 })],
      [
        'child-2',
        node({
          sessionId: 'child-2',
          roleLayer: 'reviewer',
          displayName: '安全评审员',
          updatedAt: 100,
        }),
      ],
    ]);
    const childSessions = [
      {
        id: 'child-1',
        role_layer: 'executor',
        displayName: '后端开发者',
        messages: [message({ id: 'streaming:child-1', content: '正在实现归档页接口' })],
      },
      {
        id: 'child-2',
        role_layer: 'reviewer',
        displayName: '安全评审员',
        messages: [message({ id: 'm-old-review', content: '审查权限模型' })],
      },
    ];

    render(
      <TeamActiveChildStream
        visible
        layerNodes={layerNodes}
        childSessions={childSessions}
        selectedSessionId="child-2"
        onSelectSession={onSelectSession}
      />,
    );

    expect(screen.getByTestId('team-active-child-stream').getAttribute('data-session-id')).toBe(
      'child-2',
    );
    expect(resolveActiveChildSessionIds(childSessions, layerNodes)).toEqual(['child-1', 'child-2']);

    fireEvent.click(screen.getByRole('button', { name: /执行层 · 后端开发者/ }));
    expect(onSelectSession).toHaveBeenCalledWith('child-1');
  });
});
