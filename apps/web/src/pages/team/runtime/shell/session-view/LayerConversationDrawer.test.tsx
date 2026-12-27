// @vitest-environment jsdom
/**
 * LayerConversationDrawer 的行为约定：
 *   1. visible=false 不渲染；visible=true 默认展开并渲染第一个实例的会话；
 *   2. 头部折叠按钮可收起 / 再展开，aria-expanded 同步；
 *   3. 传入 target（卡片墙「完整会话」入口）时自动展开并聚焦该角色实例；
 *   4. target 的 nonce 变化时重新展开 —— 「收起抽屉后再点同一张卡片」必须有效；
 *   5. target 指向 layer store 里还没有节点的实例，也要能渲染出完整会话
 *      （卡片墙的数据来自会话恢复接口，可能早于 layer store 落库）；
 *   6. scopeSessionId 只保留当前团队会话子树内的角色实例；
 *   7. 状态文案为中文，Esc 关闭。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayerStore } from '../../../../../stores/team/team-events.js';
import { LayerConversationDrawer } from './LayerConversationDrawer.js';

vi.mock('../../../conversation/TeamConversationView.js', () => ({
  TeamConversationView: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="full-session">{sessionId}</div>
  ),
}));

function seedNodes(
  nodes: Array<{
    sessionId: string;
    roleLayer?: 'reception' | 'pm1' | 'pm2' | 'executor' | 'reviewer';
    parentSessionId?: string | null;
    state?: 'idle' | 'running' | 'completed' | 'failed';
    displayName?: string;
  }>,
): void {
  useLayerStore.getState().replaceAll(
    nodes.map((node, index) => ({
      sessionId: node.sessionId,
      roleLayer: node.roleLayer ?? ('executor' as const),
      parentSessionId: node.parentSessionId ?? null,
      state: node.state ?? (index === 0 ? ('running' as const) : ('completed' as const)),
      ...(node.displayName ? { displayName: node.displayName } : {}),
    })),
  );
}

afterEach(() => {
  cleanup();
  useLayerStore.getState().clear();
});

describe('LayerConversationDrawer', () => {
  it('visible=false 时不渲染', () => {
    seedNodes([{ sessionId: 's-1' }]);
    render(<LayerConversationDrawer visible={false} />);

    expect(screen.queryByText('层级对话')).toBeNull();
  });

  it('visible=true 默认展开并渲染第一个实例；头部按钮可收起再展开', () => {
    seedNodes([{ sessionId: 's-1' }]);
    render(<LayerConversationDrawer visible />);

    expect(screen.getByTestId('full-session').textContent).toBe('s-1');
    const toggle = screen.getByRole('button', { name: /^层级对话/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(toggle);
    expect(screen.queryByTestId('full-session')).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(screen.getByTestId('full-session').textContent).toBe('s-1');
  });

  it('传入 target 时自动展开并聚焦该角色实例', () => {
    seedNodes([{ sessionId: 's-1' }, { sessionId: 's-2' }]);
    render(<LayerConversationDrawer visible target={{ sessionId: 's-2', nonce: 1 }} />);

    expect(screen.getByTestId('full-session').textContent).toBe('s-2');
  });

  it('target 的 nonce 变化时重新展开（收起后能再次打开同一张卡片）', () => {
    seedNodes([{ sessionId: 's-1' }, { sessionId: 's-2' }]);
    const { rerender } = render(
      <LayerConversationDrawer visible target={{ sessionId: 's-2', nonce: 1 }} />,
    );
    expect(screen.getByTestId('full-session').textContent).toBe('s-2');

    fireEvent.click(screen.getByRole('button', { name: /^层级对话/ }));
    expect(screen.queryByTestId('full-session')).toBeNull();

    rerender(<LayerConversationDrawer visible target={{ sessionId: 's-2', nonce: 2 }} />);
    expect(screen.getByTestId('full-session').textContent).toBe('s-2');
  });

  it('target 指向 layer store 中不存在的实例也能渲染完整会话', () => {
    seedNodes([{ sessionId: 's-1' }]);
    render(<LayerConversationDrawer visible target={{ sessionId: 's-child', nonce: 1 }} />);

    expect(screen.getByTestId('full-session').textContent).toBe('s-child');
  });

  it('layer store 为空但有 target 时照常渲染', () => {
    render(<LayerConversationDrawer visible target={{ sessionId: 's-child', nonce: 1 }} />);

    expect(screen.getByTestId('full-session').textContent).toBe('s-child');
  });

  it('target 在抽屉不可见时设置，变可见后直接是展开态（不闪收起帧）', () => {
    seedNodes([{ sessionId: 's-1' }, { sessionId: 's-2' }]);
    const { rerender } = render(
      <LayerConversationDrawer visible={false} target={{ sessionId: 's-2', nonce: 1 }} />,
    );
    rerender(<LayerConversationDrawer visible target={{ sessionId: 's-2', nonce: 1 }} />);

    expect(screen.getByTestId('full-session').textContent).toBe('s-2');
  });

  it('layer store 为空且没有 target 时整体不渲染', () => {
    render(<LayerConversationDrawer visible />);

    expect(screen.queryByText('层级对话')).toBeNull();
  });

  it('scopeSessionId 只展示当前团队会话子树内的角色实例', () => {
    seedNodes([
      { sessionId: 'root', roleLayer: 'reception', displayName: '接待总控' },
      {
        sessionId: 'child',
        roleLayer: 'executor',
        parentSessionId: 'root',
        displayName: '本团队执行',
      },
      {
        sessionId: 'other',
        roleLayer: 'executor',
        parentSessionId: 'other-root',
        displayName: '其它团队执行',
      },
    ]);
    render(<LayerConversationDrawer visible scopeSessionId="root" />);

    expect(screen.getByRole('button', { name: /本团队执行/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /其它团队执行/ })).toBeNull();
    expect(screen.getByRole('button', { name: /接待总控/ })).toBeTruthy();
  });

  it('导航项展示中文状态而非原始英文值', () => {
    seedNodes([
      {
        sessionId: 's-1',
        roleLayer: 'executor',
        state: 'running',
        displayName: '执行一号',
      },
    ]);
    render(<LayerConversationDrawer visible />);

    expect(screen.getByRole('button', { name: /执行一号 · 执行中/ })).toBeTruthy();
    expect(screen.queryByText(/running/)).toBeNull();
  });

  it('按 Esc 关闭抽屉', () => {
    const onClose = vi.fn();
    seedNodes([{ sessionId: 's-1' }]);
    render(<LayerConversationDrawer visible onClose={onClose} />);

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
