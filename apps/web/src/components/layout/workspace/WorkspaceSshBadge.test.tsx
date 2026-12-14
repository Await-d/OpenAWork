import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceSshBadge } from './WorkspaceSshBadge.js';
import type { SshConnectionLabelMap } from '../../../hooks/workspace/useSshConnectionLabels.js';

afterEach(() => {
  cleanup();
});

/** 已加载到连接名的一份标签表：`dev-box` 是用户自定义名，`user@host:port` 是端点。 */
const CONNECTIONS: SshConnectionLabelMap = new Map([
  [
    'ssh-conn-1',
    {
      id: 'ssh-conn-1',
      label: 'dev-box',
      endpoint: 'deploy@10.0.0.9:22',
      status: 'connected',
    },
  ],
]);

describe('WorkspaceSshBadge', () => {
  it('本地工作区（无连接 id）不渲染任何标识', () => {
    render(<WorkspaceSshBadge connectionId={null} connections={CONNECTIONS} />);

    expect(screen.queryByText('SSH')).toBeNull();
  });

  it('默认只标注来源，不占宽度展示连接名', () => {
    render(<WorkspaceSshBadge connectionId="ssh-conn-1" connections={CONNECTIONS} />);

    expect(screen.getByText('SSH')).not.toBeNull();
  });

  it('开启 showConnectionName 后展示「SSH · 别名」', () => {
    render(
      <WorkspaceSshBadge connectionId="ssh-conn-1" connections={CONNECTIONS} showConnectionName />,
    );

    // 只有连接名能把「同一台机器上的多个连接 / 同名远端目录」区分开。
    expect(screen.getByText('SSH · dev-box')).not.toBeNull();
  });

  it('连接列表未加载时退化为纯 SSH，仍可辨识是否远端', () => {
    render(
      <WorkspaceSshBadge connectionId="ssh-conn-1" connections={new Map()} showConnectionName />,
    );

    const badge = screen.getByText('SSH');
    expect(badge).not.toBeNull();
    expect(badge.closest('[data-ssh-connection-id]')?.getAttribute('title')).toBe('SSH 远程工作区');
  });

  it('悬浮提示带连接名与端点，宽度被截断时信息不丢', () => {
    render(
      <WorkspaceSshBadge connectionId="ssh-conn-1" connections={CONNECTIONS} showConnectionName />,
    );

    const badge = document.querySelector('[data-ssh-connection-id="ssh-conn-1"]');
    expect(badge?.getAttribute('title')).toBe('SSH 远程工作区 · dev-box（deploy@10.0.0.9:22）');
  });

  it('maxWidth 覆盖默认宽度上限，供窄侧栏让位给分组标题', () => {
    render(
      <WorkspaceSshBadge
        connectionId="ssh-conn-1"
        connections={CONNECTIONS}
        showConnectionName
        maxWidth={120}
      />,
    );

    const badge = document.querySelector('[data-ssh-connection-id="ssh-conn-1"]');
    expect((badge as HTMLElement).style.maxWidth).toBe('120px');
  });
});
