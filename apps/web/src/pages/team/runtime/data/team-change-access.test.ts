import { describe, expect, it } from 'vitest';
import { resolveTeamChangeScope, type ResolveTeamChangeScopeInput } from './team-change-access.js';

function buildInput(
  overrides: Partial<ResolveTeamChangeScopeInput> = {},
): ResolveTeamChangeScopeInput {
  return {
    selectedTeamId: 'session-1',
    isSharedSession: false,
    sharedPermission: null,
    sharedWorkspacePath: null,
    sessionWorkspacePath: '/repo/session',
    fallbackWorkspacePath: '/repo/fallback',
    ...overrides,
  };
}

describe('resolveTeamChangeScope', () => {
  it('未选中会话时返回空作用域（owner、无 sessionId / workspacePath）', () => {
    expect(resolveTeamChangeScope(buildInput({ selectedTeamId: '' }))).toEqual({
      sessionId: null,
      workspacePath: null,
      access: { kind: 'owner' },
    });
    expect(resolveTeamChangeScope(buildInput({ selectedTeamId: '   ' }))).toEqual({
      sessionId: null,
      workspacePath: null,
      access: { kind: 'owner' },
    });
  });

  it('共享会话使用共享工作区路径与共享权限，缺省权限回落 view', () => {
    expect(
      resolveTeamChangeScope(
        buildInput({
          isSharedSession: true,
          sharedPermission: 'comment',
          sharedWorkspacePath: '/repo/shared',
        }),
      ),
    ).toEqual({
      sessionId: 'session-1',
      workspacePath: '/repo/shared',
      access: { kind: 'shared', permission: 'comment' },
    });

    expect(
      resolveTeamChangeScope(
        buildInput({
          isSharedSession: true,
          sharedPermission: null,
          sharedWorkspacePath: null,
          fallbackWorkspacePath: '/repo/fallback',
        }),
      ),
    ).toEqual({
      sessionId: 'session-1',
      workspacePath: '/repo/fallback',
      access: { kind: 'shared', permission: 'view' },
    });
  });

  it('本地会话使用会话工作区路径，缺失时回落到 fallback', () => {
    expect(resolveTeamChangeScope(buildInput())).toEqual({
      sessionId: 'session-1',
      workspacePath: '/repo/session',
      access: { kind: 'owner' },
    });

    expect(
      resolveTeamChangeScope(
        buildInput({ sessionWorkspacePath: null, fallbackWorkspacePath: '/repo/fallback' }),
      ),
    ).toEqual({
      sessionId: 'session-1',
      workspacePath: '/repo/fallback',
      access: { kind: 'owner' },
    });
  });
});
