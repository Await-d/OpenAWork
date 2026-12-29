import { describe, expect, it } from 'vitest';
import type { TeamRuntimeSessionRecord } from '@openAwork/web-client';
import { buildWorkspaceGroupsProjection } from './team-runtime-reference-projections.js';

function makeSession(
  overrides: Partial<TeamRuntimeSessionRecord> & { id: string },
): TeamRuntimeSessionRecord {
  return {
    metadataJson: '{}',
    parentSessionId: null,
    roleLayer: null,
    stateStatus: 'idle',
    title: overrides.id,
    updatedAt: '2026-12-29T00:00:00Z',
    workspacePath: null,
    ...overrides,
  };
}

function project(
  sessions: TeamRuntimeSessionRecord[],
  activeWorkspaceId: string | null,
  root: string | null,
) {
  return buildWorkspaceGroupsProjection({
    activeWorkspaceDefaultWorkingRoot: root,
    activeWorkspaceId,
    createdSessionId: null,
    effectiveSessions: sessions,
    effectiveSharedSessions: [],
    runtimeSessionStatuses: new Map(),
    sharedSessionStatuses: new Map(),
    runtimeTasks: [],
    selectedSharedSessionId: null,
  });
}

describe('buildWorkspaceGroupsProjection 的默认选中会话归属', () => {
  it('优先选中当前工作区的根会话，不选中嵌套工作区的会话', () => {
    const projection = project(
      [
        // 更新的嵌套工作区会话排在前面，用于验证不会被误选。
        makeSession({
          id: 'dice-root',
          metadataJson: JSON.stringify({ teamWorkspaceId: 'ws-dice' }),
          workspacePath: '/repo/game/dice',
        }),
        makeSession({
          id: 'game-root',
          metadataJson: JSON.stringify({ teamWorkspaceId: 'ws-game' }),
          workspacePath: '/repo/game',
        }),
      ],
      'ws-game',
      '/repo/game',
    );

    expect(projection.defaultSelectedTeamId).toBe('game-root');
    expect(projection.defaultReceptionSessionId).toBe('game-root');
  });

  it('当前工作区没有会话时不回退到其他工作区的会话', () => {
    const projection = project(
      [
        makeSession({
          id: 'dice-root',
          metadataJson: JSON.stringify({ teamWorkspaceId: 'ws-dice' }),
          workspacePath: '/repo/game/dice',
        }),
      ],
      'ws-empty',
      '/repo/empty',
    );

    expect(projection.defaultSelectedTeamId).toBe('');
    expect(projection.defaultReceptionSessionId).toBe('');
  });

  it('当前工作区根目录下的子目录会话仍归属当前工作区', () => {
    const projection = project(
      [
        makeSession({
          id: 'subdir-root',
          metadataJson: JSON.stringify({ teamWorkspaceId: 'ws-blog' }),
          workspacePath: '/repo/blog/packages/app',
        }),
      ],
      'ws-blog',
      '/repo/blog',
    );

    expect(projection.defaultSelectedTeamId).toBe('subdir-root');
  });

  it('共用同一根目录的工作区不互相回退默认会话', () => {
    const projection = project(
      [
        makeSession({
          id: 'game-root',
          metadataJson: JSON.stringify({ teamWorkspaceId: 'ws-game' }),
          workspacePath: '/repo/game',
        }),
      ],
      'ws-gm',
      '/repo/game',
    );

    expect(projection.defaultSelectedTeamId).toBe('');
  });
});
