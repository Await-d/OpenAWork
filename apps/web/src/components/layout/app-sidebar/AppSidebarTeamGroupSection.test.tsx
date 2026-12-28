// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TeamWorkspaceGroup } from '../../../hooks/workspace/useTeamSidebarSessions.js';
import { AppSidebarTeamGroupSection } from './AppSidebarTeamGroupSection.js';

function renderGroup(group: TeamWorkspaceGroup) {
  return render(
    <AppSidebarTeamGroupSection
      group={group}
      activeTeamSessionId={null}
      preloadRoute={vi.fn()}
      navigate={vi.fn()}
      onNewSession={vi.fn()}
      onSelectSession={vi.fn()}
      onSessionContextMenu={vi.fn()}
      renamingSessionId={null}
      renameValue=""
      onRenameChange={vi.fn()}
      onRenameCommit={vi.fn()}
      onStartRename={vi.fn()}
      onTogglePause={vi.fn()}
      onDelete={vi.fn()}
      onWorkspaceContextMenu={vi.fn()}
      workspaceRenamingId={null}
      workspaceRenameValue=""
      onWorkspaceRenameChange={vi.fn()}
      onWorkspaceRenameCommit={vi.fn()}
    />,
  );
}

function createGroup(statuses: string[]): TeamWorkspaceGroup {
  return {
    id: 'workspace-alpha',
    label: 'Alpha Team',
    sessions: statuses.map((stateStatus, index) => ({
      id: `team-session-${index}`,
      title: `团队会话 ${index}`,
      updatedAt: new Date().toISOString(),
      stateStatus,
      workspacePath: '/repo',
      teamWorkspaceId: 'workspace-alpha',
    })),
  };
}

afterEach(cleanup);

describe('AppSidebarTeamGroupSection', () => {
  it('团队会话行与 chat 会话列表同口径显示活跃状态与状态点', () => {
    renderGroup(createGroup(['running', 'paused', 'failed']));

    expect(screen.getByText('进行中')).not.toBeNull();
    expect(screen.getByText('等待处理')).not.toBeNull();
    expect(screen.getByLabelText('运行中')).not.toBeNull();
    expect(screen.getByLabelText('等待处理')).not.toBeNull();
    expect(screen.getByLabelText('上次运行失败')).not.toBeNull();

    const failedRow = screen.getByRole('button', { name: '团队会话 2' });
    expect(failedRow.getAttribute('data-session-state')).toBe('error');
  });
});
