import type * as NodeFs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const platformMocks = vi.hoisted(() => ({ platform: 'linux' as string }));

const mocks = vi.hoisted(() => ({
  resolveGatewayDataDir: vi.fn(() => '/gateway/data/agent-gateway'),
  sqliteGet: vi.fn(),
  resolveSessionWorkspacePath: vi.fn(
    (input: { metadataJson: string; sessionId: string; userId: string }) => {
      try {
        const meta = JSON.parse(input.metadataJson) as Record<string, unknown>;
        return typeof meta.workingDirectory === 'string' ? meta.workingDirectory : null;
      } catch {
        return null;
      }
    },
  ),
  parseSessionMetadataJson: vi.fn((raw: string) => {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }),
}));

vi.mock('@openAwork/platform-adapter', () => ({
  createPlatformAdapter: () => ({
    getPlatform: () => platformMocks.platform,
    getDocumentsDir: () => '/home/tester/Documents',
  }),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFs>()),
  mkdirSync: vi.fn(),
}));

vi.mock('../../infra/storage-paths.js', () => ({
  resolveGatewayDataDir: mocks.resolveGatewayDataDir,
}));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ACCESS_RESTRICTED: false,
  WORKSPACE_ROOT: '/',
  WORKSPACE_ROOTS: ['/'],
  sqliteGet: mocks.sqliteGet,
}));

vi.mock('../../session/session-workspace-resolution.js', () => ({
  resolveSessionWorkspacePath: mocks.resolveSessionWorkspacePath,
  // `getSessionWorkspaceResolution` 会走这条出口取「路径 + 远端语义」；本文件的
  // 会话都是本地工作区，故 remote 恒为 false（SSH 远端分支由 task-graph-root 测试覆盖）。
  resolveSessionWorkspaceResolution: (input: {
    metadataJson: string;
    sessionId: string;
    userId: string;
  }) => {
    const path = mocks.resolveSessionWorkspacePath(input);
    return path === null ? null : { path, remote: false };
  },
}));

vi.mock('../../session/session-workspace-metadata.js', () => ({
  parseSessionMetadataJson: mocks.parseSessionMetadataJson,
}));

describe('assertSessionWorkingDirectory unbound fallback', () => {
  beforeEach(() => {
    platformMocks.platform = 'linux';
    mocks.resolveGatewayDataDir.mockClear();
    mocks.sqliteGet.mockReset();
    mocks.resolveSessionWorkspacePath.mockClear();
  });

  it('未绑定工作区时回退到系统文档目录下的 OpenAWork，而不是盘符根 /', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: '{}',
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { assertSessionWorkingDirectory, resolveUnboundSessionWorkspaceFallback } =
      await import('../../workspace/workspace-safety.js');

    expect(resolveUnboundSessionWorkspaceFallback()).toBe('/home/tester/Documents/OpenAWork');
    expect(assertSessionWorkingDirectory('plain-chat-session')).toBe(
      '/home/tester/Documents/OpenAWork',
    );
    expect(mocks.resolveGatewayDataDir).not.toHaveBeenCalled();
  });

  it('android 平台未绑定会话仍回退到网关数据目录', async () => {
    platformMocks.platform = 'android';
    mocks.sqliteGet.mockReturnValue({
      metadata_json: '{}',
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { assertSessionWorkingDirectory, resolveUnboundSessionWorkspaceFallback } =
      await import('../../workspace/workspace-safety.js');

    expect(resolveUnboundSessionWorkspaceFallback()).toBe('/gateway/data/agent-gateway');
    expect(assertSessionWorkingDirectory('plain-chat-session')).toBe('/gateway/data/agent-gateway');
    expect(mocks.resolveGatewayDataDir).toHaveBeenCalled();
  });

  it('已绑定工作区时原样返回会话路径，不允许回退', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: JSON.stringify({ workingDirectory: 'C:\\Users\\lenovo\\project' }),
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue('C:\\Users\\lenovo\\project');

    const { assertSessionWorkingDirectory } = await import('../../workspace/workspace-safety.js');

    expect(assertSessionWorkingDirectory('bound-session')).toBe('C:\\Users\\lenovo\\project');
    expect(mocks.resolveGatewayDataDir).not.toHaveBeenCalled();
  });

  it('team 会话要求绑定工作区时，未绑定直接抛错而不是回退', async () => {
    mocks.sqliteGet.mockImplementation((query: string) => {
      if (query.includes('role_layer') && query.includes('team_parent_session_id')) {
        return {
          metadata_json: '{}',
          user_id: 'user-1',
          role_layer: 'executor',
          team_parent_session_id: 'parent-1',
        };
      }
      return {
        metadata_json: '{}',
        user_id: 'user-1',
      };
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { assertSessionWorkingDirectory } = await import('../../workspace/workspace-safety.js');

    expect(() => assertSessionWorkingDirectory('team-session')).toThrow(/当前会话未绑定工作区/);
    expect(mocks.resolveGatewayDataDir).not.toHaveBeenCalled();
  });

  it('未绑定会话显式传入 / 或占位路径时改写为系统文档目录', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: '{}',
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { isFilesystemRootOrPlaceholderPath, rewriteUnboundPlaceholderPath } =
      await import('../../workspace/workspace-safety.js');

    expect(isFilesystemRootOrPlaceholderPath('/')).toBe(true);
    expect(isFilesystemRootOrPlaceholderPath('/absolute/workspace/path')).toBe(true);
    expect(isFilesystemRootOrPlaceholderPath('C:\\')).toBe(true);
    expect(isFilesystemRootOrPlaceholderPath('/home/await/project')).toBe(false);

    expect(rewriteUnboundPlaceholderPath('plain-chat-session', '/')).toBe(
      '/home/tester/Documents/OpenAWork',
    );
    expect(rewriteUnboundPlaceholderPath('plain-chat-session', '/absolute/workspace/path')).toBe(
      '/home/tester/Documents/OpenAWork',
    );
    expect(rewriteUnboundPlaceholderPath('plain-chat-session', '/home/await/project')).toBe(
      '/home/await/project',
    );
  });

  it('已绑定会话即使 path 是 / 也不改写', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: JSON.stringify({ workingDirectory: 'C:\\Users\\lenovo\\project' }),
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue('C:\\Users\\lenovo\\project');

    const { rewriteUnboundPlaceholderPath } = await import('../../workspace/workspace-safety.js');

    expect(rewriteUnboundPlaceholderPath('bound-session', '/')).toBe('/');
    expect(mocks.resolveGatewayDataDir).not.toHaveBeenCalled();
  });

  it('assertSessionWorkspacePath 在未绑定时把 / 改写后再做主机校验', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: '{}',
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { assertSessionWorkspacePath } = await import('../../workspace/workspace-safety.js');

    // unrestricted 模式下 fallback 路径可通过 validateWorkspacePath；
    // 关键是验证不会在改写前因 `/` 触发跨平台主机错误。
    const safePath = assertSessionWorkspacePath({
      path: '/',
      sessionId: 'plain-chat-session',
    });
    expect(safePath).toBe('/home/tester/Documents/OpenAWork');
  });

  it('已绑定会话将相对路径解析到会话工作区', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: JSON.stringify({ workingDirectory: '/workspace/project' }),
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue('/workspace/project');

    const { assertSessionWorkspacePath } = await import('../../workspace/workspace-safety.js');

    expect(
      assertSessionWorkspacePath({
        path: 'temp/render-status-health.mjs',
        sessionId: 'bound-session',
      }),
    ).toBe('/workspace/project/temp/render-status-health.mjs');
  });

  it('未绑定会话的相对路径回退到默认工作区（与工具执行根同口径）', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: '{}',
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { assertSessionWorkspacePath } = await import('../../workspace/workspace-safety.js');

    // 修复前：workingDirectory 为 null 时相对路径没有任何基准，
    // `resolveWorkspaceEntryPath` 直接返回 null → `Forbidden workspace path`；
    // 而同一会话的 bash 却以默认工作区为 cwd 正常执行（口径不一致）。
    expect(
      assertSessionWorkspacePath({
        path: 'services/agent-gateway/src',
        sessionId: 'plain-chat-session',
      }),
    ).toBe('/home/tester/Documents/OpenAWork/services/agent-gateway/src');
  });

  it('未绑定会话的相对路径越界（..）仍被拒绝', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: '{}',
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { assertSessionWorkspacePath } = await import('../../workspace/workspace-safety.js');

    // 回退只提供解析基准，不放开越界：`..` 逃逸仍要按 forbidden 拒绝。
    expect(() =>
      assertSessionWorkspacePath({
        path: '../outside-project/secret.ts',
        sessionId: 'plain-chat-session',
      }),
    ).toThrow(/Forbidden workspace path/);
  });
});

/**
 * 回归（2026-11-27 线上排障 #4/#5）：`tool-sandbox.ts` 的 FILE_TOOLS 前置闸早于
 * `normalizeWorkspaceManagedRawInput` 执行，若直接拿模型传入的**相对路径**去校验，
 * `validateWorkspacePath` 会因「非绝对路径」返回 null → 判成 `forbidden-path`，
 * 回报 `Forbidden workspace path: services/agent-gateway/src`——而同一个会话里
 * `bash grep services/agent-gateway/src` 却能成功（bash 只校验 workdir）。
 *
 * 闸现在先用 `resolveSessionScopedInputPath` 解析成绝对路径再校验；下面三条锁住
 * 「必须解析」「解析后可放行」「越界仍拒绝」。
 */
describe('FILE_TOOLS 前置闸的相对路径解析', () => {
  beforeEach(() => {
    platformMocks.platform = 'linux';
    mocks.resolveGatewayDataDir.mockClear();
    mocks.sqliteGet.mockReset();
    mocks.resolveSessionWorkspacePath.mockClear();
  });

  it('原始相对路径直接校验必被判 forbidden（证明闸必须解析）', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: '{}',
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { validateSessionWorkspacePath } = await import('../../workspace/workspace-safety.js');

    expect(
      validateSessionWorkspacePath({
        path: 'services/agent-gateway/src',
        sessionId: 'plain-chat-session',
        access: 'read',
      }),
    ).toMatchObject({ ok: false, reason: 'forbidden-path' });
  });

  it('未绑定会话解析到默认工作区后可通过校验', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: '{}',
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue(null);

    const { resolveSessionScopedInputPath, validateSessionWorkspacePath } =
      await import('../../workspace/workspace-safety.js');

    const resolved = resolveSessionScopedInputPath(
      'plain-chat-session',
      'services/agent-gateway/src',
    );
    expect(resolved).toBe('/home/tester/Documents/OpenAWork/services/agent-gateway/src');
    expect(
      validateSessionWorkspacePath({
        path: resolved ?? '',
        sessionId: 'plain-chat-session',
        access: 'read',
      }),
    ).toMatchObject({ ok: true });
  });

  it('已绑定会话解析到工作区下，越界（..）仍返回 null 交由闸拒绝', async () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: JSON.stringify({ workingDirectory: '/workspace/project' }),
      user_id: 'user-1',
      role_layer: null,
      team_parent_session_id: null,
    });
    mocks.resolveSessionWorkspacePath.mockReturnValue('/workspace/project');

    const { resolveSessionScopedInputPath } = await import('../../workspace/workspace-safety.js');

    expect(resolveSessionScopedInputPath('bound-session', 'temp/a.ts')).toBe(
      '/workspace/project/temp/a.ts',
    );
    // 绝对路径不做任何改写（含越界绝对路径）——是否允许由后续校验判定。
    expect(resolveSessionScopedInputPath('bound-session', '/etc/passwd')).toBe('/etc/passwd');
    // 相对路径逃逸出工作区：解析失败 → 闸保留原文 → 校验按 forbidden 拒绝。
    expect(resolveSessionScopedInputPath('bound-session', '../outside.ts')).toBeNull();
  });
});
