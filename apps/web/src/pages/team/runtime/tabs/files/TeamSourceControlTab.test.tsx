// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamChangeScope } from '../../data/team-change-access.js';
import { TeamSourceControlTab } from './TeamSourceControlTab.js';

const mocks = vi.hoisted(() => ({
  panelProps: null as Record<string, unknown> | null,
}));

vi.mock('../../../../../components/session-review/source-control/SourceControlPanel.js', () => ({
  SourceControlPanel: (props: Record<string, unknown>) => {
    mocks.panelProps = props;
    return <div data-testid="source-control-panel" />;
  },
}));

const OWNER_SCOPE: TeamChangeScope = {
  sessionId: 'session-1',
  workspacePath: '/repo/session',
  access: { kind: 'owner' },
};

beforeEach(() => {
  mocks.panelProps = null;
});

afterEach(() => {
  cleanup();
});

describe('TeamSourceControlTab', () => {
  it('共享会话渲染只读提示（role=status），不挂载 SourceControlPanel', () => {
    render(
      <TeamSourceControlTab
        gatewayUrl="https://gateway.test"
        token="token-1"
        scope={{
          sessionId: 'shared-1',
          workspacePath: '/repo/shared',
          access: { kind: 'shared', permission: 'operate' },
        }}
      />,
    );

    expect(screen.getByRole('status').textContent).toContain('共享会话不提供源代码管理');
    expect(screen.queryByTestId('source-control-panel')).toBeNull();
    expect(mocks.panelProps).toBeNull();
  });

  it('缺少网关或 token 时渲染提示，不挂载面板', () => {
    render(<TeamSourceControlTab gatewayUrl={null} token="token-1" scope={OWNER_SCOPE} />);
    expect(screen.getByRole('status').textContent).toContain('未连接到网关');
    expect(screen.queryByTestId('source-control-panel')).toBeNull();

    cleanup();
    render(
      <TeamSourceControlTab gatewayUrl="https://gateway.test" token={null} scope={OWNER_SCOPE} />,
    );
    expect(screen.getByRole('status').textContent).toContain('未连接到网关');
    expect(screen.queryByTestId('source-control-panel')).toBeNull();
  });

  it('缺少 workspacePath 时渲染提示，不挂载面板', () => {
    render(
      <TeamSourceControlTab
        gatewayUrl="https://gateway.test"
        token="token-1"
        scope={{ ...OWNER_SCOPE, workspacePath: null }}
      />,
    );

    expect(screen.getByRole('status').textContent).toContain('未绑定工作区');
    expect(screen.queryByTestId('source-control-panel')).toBeNull();
  });

  it('owner 会话挂载 SourceControlPanel 并透传 gatewayUrl / token / workspacePath', () => {
    render(
      <TeamSourceControlTab
        gatewayUrl="https://gateway.test"
        token="token-1"
        scope={OWNER_SCOPE}
      />,
    );

    expect(screen.getByTestId('source-control-panel')).toBeTruthy();
    expect(mocks.panelProps).toEqual({
      enabled: true,
      gatewayUrl: 'https://gateway.test',
      token: 'token-1',
      workspacePath: '/repo/session',
    });
  });
});
