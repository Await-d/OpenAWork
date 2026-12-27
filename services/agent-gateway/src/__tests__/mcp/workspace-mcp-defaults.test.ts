/**
 * 工作区级 MCP 默认白名单（`mcp/workspace-mcp-defaults.ts`）。
 *
 * 两组断言：
 *   1. `resolveSessionMcpAllowlist` 的优先级与三态返回值（`undefined` / `[]` / ids）
 *      —— 这是唯一会被 `listMcpToolsForSession` 消费的契约，必须逐条锁住；
 *   2. 读写往返与降级（坏 JSON / 空数组 / workspace 为 null）。
 *
 * `infra/db.js` 用进程内 Map 打桩：这两个函数只做单键 GET/UPSERT，不需要真库。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => new Map<string, string>());
const resolveWorkspacePath = vi.hoisted(() => vi.fn((): string | null => '/workspace/project-a'));

vi.mock('../../infra/db.js', () => ({
  sqliteGet: vi.fn((_query: string, params: readonly unknown[]) => {
    const [userId, key] = params as [string, string];
    const value = settings.get(`${userId}::${key}`);
    return value === undefined ? undefined : { value };
  }),
  sqliteRun: vi.fn((_query: string, params: readonly unknown[]) => {
    const [userId, key, value] = params as [string, string, string];
    settings.set(`${userId}::${key}`, value);
  }),
}));

vi.mock('../../infra/gateway-logger.js', () => ({
  logGatewayWarn: vi.fn(),
}));

// `resolveSessionMcpAllowlistForSession` 的工作区解析是惰性回调（模块不能静态依赖
// `session-workspace-resolution.js`，否则会把 `workspace-paths` 拉进所有 mock 了
// `infra/db.js` 的既有测试）。这里用替身验证「显式声明时不调用」。
import {
  MCP_WORKSPACE_SCOPES_KEY,
  readMcpWorkspaceScopes,
  readWorkspaceMcpDefaults,
  resolveSessionMcpAllowlist,
  resolveSessionMcpAllowlistForSession,
  resolveSessionMcpPolicy,
  resolveSessionMcpPolicyForSession,
  resolveWorkspaceScopeDeniedServerIds,
  WORKSPACE_MCP_DEFAULTS_KEY,
  writeMcpWorkspaceScopes,
  writeWorkspaceMcpDefaults,
} from '../../mcp/workspace-mcp-defaults.js';

const USER = 'user-1';
const ROOT = '/workspace/project-a';

beforeEach(() => {
  settings.clear();
  resolveWorkspacePath.mockClear();
});

describe('resolveSessionMcpAllowlist', () => {
  describe('会话显式声明优先', () => {
    it('显式有值时忽略工作区默认', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: ['github'],
          workspaceDefaults: ['filesystem'],
          isTeamSession: false,
        }),
      ).toEqual(['github']);
    });

    it('显式空数组在非 team 会话里保持「不限制」（既有语义，不得改成空名单）', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: [],
          workspaceDefaults: ['filesystem'],
          isTeamSession: false,
        }),
      ).toBeUndefined();
    });

    it('显式空数组在 team 会话里是「只有内置」', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: [],
          workspaceDefaults: ['filesystem'],
          isTeamSession: true,
        }),
      ).toEqual([]);
    });

    it('显式值里的非字符串 / 空白 / 重复项被剔除', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: [' github ', 'github', '', 42, null, 'fs'],
          workspaceDefaults: [],
          isTeamSession: false,
        }),
      ).toEqual(['github', 'fs']);
    });
  });

  describe('会话未声明时回落工作区默认', () => {
    it('非 team 会话拿到工作区默认', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: undefined,
          workspaceDefaults: ['github', 'filesystem'],
          isTeamSession: false,
        }),
      ).toEqual(['github', 'filesystem']);
    });

    it('team 会话同样拿到工作区默认（工作区优先于「空即只有内置」的兜底）', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: undefined,
          workspaceDefaults: ['github'],
          isTeamSession: true,
        }),
      ).toEqual(['github']);
    });

    it('非数组的脏值等同于「未声明」', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: 'github',
          workspaceDefaults: ['filesystem'],
          isTeamSession: false,
        }),
      ).toEqual(['filesystem']);
    });
  });

  describe('两侧都为空时的三态', () => {
    it('非 team 会话返回 undefined（不过滤）', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: undefined,
          workspaceDefaults: [],
          isTeamSession: false,
        }),
      ).toBeUndefined();
    });

    it('team 会话返回空数组（只保留内置）', () => {
      expect(
        resolveSessionMcpAllowlist({
          explicit: undefined,
          workspaceDefaults: [],
          isTeamSession: true,
        }),
      ).toEqual([]);
    });
  });
});

describe('resolveSessionMcpAllowlistForSession', () => {
  it('会话显式声明时短路工作区解析', () => {
    expect(
      resolveSessionMcpAllowlistForSession({
        explicit: ['github'],
        isTeamSession: false,
        userId: USER,
        resolveWorkspaceRoot: resolveWorkspacePath,
      }),
    ).toEqual(['github']);
    // 显式声明的会话用不到工作区默认，不该为它付一次递归解析
    expect(resolveWorkspacePath).not.toHaveBeenCalled();
  });

  it('会话未声明时读工作区默认', () => {
    writeWorkspaceMcpDefaults(USER, '/workspace/project-a', ['filesystem']);
    expect(
      resolveSessionMcpAllowlistForSession({
        explicit: undefined,
        isTeamSession: false,
        userId: USER,
        resolveWorkspaceRoot: resolveWorkspacePath,
      }),
    ).toEqual(['filesystem']);
    expect(resolveWorkspacePath).toHaveBeenCalledTimes(1);
  });

  it('未声明 + 工作区无配置 + team → 空名单（只有内置）', () => {
    expect(
      resolveSessionMcpAllowlistForSession({
        explicit: undefined,
        isTeamSession: true,
        userId: USER,
        resolveWorkspaceRoot: resolveWorkspacePath,
      }),
    ).toEqual([]);
  });

  it('未声明 + 工作区无配置 + 非 team → 不过滤', () => {
    expect(
      resolveSessionMcpAllowlistForSession({
        explicit: undefined,
        isTeamSession: false,
        userId: USER,
        resolveWorkspaceRoot: resolveWorkspacePath,
      }),
    ).toBeUndefined();
  });
});

describe('workspace MCP defaults 读写', () => {
  it('写入后可读回', () => {
    writeWorkspaceMcpDefaults(USER, ROOT, ['github', 'filesystem']);
    expect(readWorkspaceMcpDefaults(USER, ROOT)).toEqual(['github', 'filesystem']);
  });

  it('按 workpace root 隔离', () => {
    writeWorkspaceMcpDefaults(USER, ROOT, ['github']);
    writeWorkspaceMcpDefaults(USER, '/workspace/project-b', ['filesystem']);
    expect(readWorkspaceMcpDefaults(USER, ROOT)).toEqual(['github']);
    expect(readWorkspaceMcpDefaults(USER, '/workspace/project-b')).toEqual(['filesystem']);
  });

  it('写空数组等于清除该工作区配置', () => {
    writeWorkspaceMcpDefaults(USER, ROOT, ['github']);
    writeWorkspaceMcpDefaults(USER, ROOT, []);
    expect(readWorkspaceMcpDefaults(USER, ROOT)).toEqual([]);
    // 键被删掉，而不是留下一个空数组条目
    const stored = JSON.parse(settings.get(`${USER}::${WORKSPACE_MCP_DEFAULTS_KEY}`) ?? '{}');
    expect(stored).toEqual({});
  });

  it('清除一个工作区不影响其它工作区', () => {
    writeWorkspaceMcpDefaults(USER, ROOT, ['github']);
    writeWorkspaceMcpDefaults(USER, '/workspace/project-b', ['filesystem']);
    writeWorkspaceMcpDefaults(USER, ROOT, []);
    expect(readWorkspaceMcpDefaults(USER, '/workspace/project-b')).toEqual(['filesystem']);
  });

  it('没有配置时返回空数组', () => {
    expect(readWorkspaceMcpDefaults(USER, ROOT)).toEqual([]);
  });

  it('workspaceRoot 为 null 时不读库、返回空数组', () => {
    expect(readWorkspaceMcpDefaults(USER, null)).toEqual([]);
  });

  it('坏 JSON 降级为空数组而不是抛错', () => {
    settings.set(`${USER}::${WORKSPACE_MCP_DEFAULTS_KEY}`, '{not json');
    expect(readWorkspaceMcpDefaults(USER, ROOT)).toEqual([]);
  });

  it('坏 JSON 下的写入从空对象重建（不让坏值永久生效）', () => {
    settings.set(`${USER}::${WORKSPACE_MCP_DEFAULTS_KEY}`, '{not json');
    writeWorkspaceMcpDefaults(USER, ROOT, ['github']);
    expect(readWorkspaceMcpDefaults(USER, ROOT)).toEqual(['github']);
  });
});

describe('MCP 工作区可用范围（scopes）', () => {
  it('写入后可读回，空数组条目被剔除（等价全局）', () => {
    writeMcpWorkspaceScopes(USER, {
      github: ['/workspace/project-a', '/workspace/project-a/', ''],
      filesystem: [],
    });
    expect(readMcpWorkspaceScopes(USER)).toEqual({
      github: ['/workspace/project-a'],
    });
  });

  it('没有配置时返回空对象（全部全局可用）', () => {
    expect(readMcpWorkspaceScopes(USER)).toEqual({});
  });

  it('坏 JSON 降级为空对象而不是抛错', () => {
    settings.set(`${USER}::${MCP_WORKSPACE_SCOPES_KEY}`, '{not json');
    expect(readMcpWorkspaceScopes(USER)).toEqual({});
  });

  it('resolveWorkspaceScopeDeniedServerIds 按工作区过滤，未命中与空工作区都排除', () => {
    const scopes = {
      github: ['/workspace/project-a'],
      xhs: ['/workspace/project-b'],
    };
    expect(resolveWorkspaceScopeDeniedServerIds(scopes, '/workspace/project-a')).toEqual(['xhs']);
    expect(resolveWorkspaceScopeDeniedServerIds(scopes, '/workspace/project-b')).toEqual([
      'github',
    ]);
    expect(resolveWorkspaceScopeDeniedServerIds(scopes, null)).toEqual(['github', 'xhs']);
    expect(resolveWorkspaceScopeDeniedServerIds({}, '/workspace/project-a')).toEqual([]);
  });

  it('resolveSessionMcpPolicyForSession 在未声明时叠加范围限制', () => {
    writeMcpWorkspaceScopes(USER, { github: ['/workspace/project-a'] });
    const allowedWorkspace = resolveSessionMcpPolicyForSession({
      explicit: undefined,
      isTeamSession: false,
      userId: USER,
      resolveWorkspaceRoot: () => '/workspace/project-a',
    });
    expect(allowedWorkspace).toEqual({});

    const deniedWorkspace = resolveSessionMcpPolicyForSession({
      explicit: undefined,
      isTeamSession: false,
      userId: USER,
      resolveWorkspaceRoot: () => '/workspace/project-b',
    });
    expect(deniedWorkspace).toEqual({ deniedServerIds: ['github'] });
  });

  it('会话显式声明时忽略工作区范围限制（显式绑定优先）', () => {
    writeMcpWorkspaceScopes(USER, { github: ['/workspace/project-a'] });
    expect(
      resolveSessionMcpPolicyForSession({
        explicit: ['github'],
        isTeamSession: false,
        userId: USER,
        resolveWorkspaceRoot: () => '/workspace/project-b',
      }),
    ).toEqual({ allowedServerIds: ['github'] });
  });

  it('范围限制不会放宽团队最小授权', () => {
    writeMcpWorkspaceScopes(USER, { github: ['/workspace/project-a'] });
    expect(
      resolveSessionMcpPolicyForSession({
        explicit: undefined,
        isTeamSession: true,
        userId: USER,
        resolveWorkspaceRoot: () => '/workspace/project-a',
      }),
    ).toEqual({ allowedServerIds: [] });
  });

  it('工作区解析不到时，被限定到具体工作区的 server 一律排除', () => {
    writeMcpWorkspaceScopes(USER, { github: ['/workspace/project-a'] });
    expect(
      resolveSessionMcpPolicyForSession({
        explicit: undefined,
        isTeamSession: false,
        userId: USER,
        resolveWorkspaceRoot: () => null,
      }),
    ).toEqual({ deniedServerIds: ['github'] });
  });

  it('旧工作区白名单与范围限制可以叠加（限制只收窄）', () => {
    writeWorkspaceMcpDefaults(USER, ROOT, ['github', 'filesystem']);
    writeMcpWorkspaceScopes(USER, { github: ['/workspace/project-b'] });
    expect(
      resolveSessionMcpPolicyForSession({
        explicit: undefined,
        isTeamSession: false,
        userId: USER,
        resolveWorkspaceRoot: () => ROOT,
      }),
    ).toEqual({ allowedServerIds: ['github', 'filesystem'], deniedServerIds: ['github'] });
  });

  it('纯函数版本支持无 userId 的回退路径', () => {
    expect(
      resolveSessionMcpPolicy({
        explicit: undefined,
        workspaceDefaults: [],
        deniedServerIds: [],
        isTeamSession: true,
      }),
    ).toEqual({ allowedServerIds: [] });
    expect(
      resolveSessionMcpPolicy({
        explicit: undefined,
        workspaceDefaults: [],
        deniedServerIds: [],
        isTeamSession: false,
      }),
    ).toEqual({});
  });
});
