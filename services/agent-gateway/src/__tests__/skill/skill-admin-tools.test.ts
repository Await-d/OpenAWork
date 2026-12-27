/**
 * `skill_manage` 工具回归（真实内存 SQLite + 真实 installed_skills 存储层；
 * 注册源客户端被 mock，github: / claude-marketplace: 的 fetch 按用例 mock，避免网络）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as SkillsRoutesModule from '../../routes/skills.js';
import type * as AdminModule from '../../skill/skill-admin-tools.js';
import type * as SystemSkillsModule from '../../skill/system-skills.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['WORKSPACE_ACCESS_MODE'] = 'unrestricted';

const registryMock = vi.hoisted(() => ({
  installMock: vi.fn(),
  searchMock: vi.fn(),
}));
const builtInCatalogMock = vi.hoisted(() => vi.fn());
const systemSkillsMock = vi.hoisted(() => ({
  syncSystemSkillsForUserMock: vi.fn(),
}));

vi.mock('../../routes/skills.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SkillsRoutesModule>();
  return {
    ...actual,
    createRegistryClient: () => ({
      install: registryMock.installMock,
      search: registryMock.searchMock,
    }),
    searchBuiltInSkillCatalog: builtInCatalogMock,
  };
});

vi.mock('../../skill/system-skills.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SystemSkillsModule>();
  return {
    ...actual,
    syncSystemSkillsForUser: systemSkillsMock.syncSystemSkillsForUserMock,
  };
});

let dbModule: typeof DbModule;
let admin: typeof AdminModule;

const USER_ID = 'u-skill-manage';
const SESSION_ID = 's-skill-manage';
const TEAM_SESSION_ID = 's-skill-team';
const CRON_SESSION_ID = 's-skill-cron';
const CHANNEL_SESSION_ID = 's-skill-channel';

function manifestFor(skillId: string, overrides: Record<string, unknown> = {}) {
  return {
    apiVersion: 'agent-skill/v1',
    id: skillId,
    name: skillId,
    displayName: skillId,
    version: '1.0.0',
    description: `Skill ${skillId}`,
    capabilities: [],
    permissions: [{ type: 'filesystem', scope: '**', required: true }],
    ...overrides,
  };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  admin = await import('../../skill/skill-admin-tools.js');
});

beforeEach(() => {
  registryMock.installMock.mockReset();
  registryMock.searchMock.mockReset();
  registryMock.searchMock.mockResolvedValue([]);
  builtInCatalogMock.mockReset();
  builtInCatalogMock.mockResolvedValue([]);
  systemSkillsMock.syncSystemSkillsForUserMock.mockReset();
  systemSkillsMock.syncSystemSkillsForUserMock.mockResolvedValue({
    added: 0,
    updated: 0,
    removed: 0,
    total: 0,
  });
  dbModule.sqliteRun('DELETE FROM installed_skills', []);
  dbModule.sqliteRun('DELETE FROM chat_workspace_skill_selections', []);
  dbModule.sqliteRun('DELETE FROM chat_session_skill_overrides', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'demo', '{}', 'idle')`,
    [SESSION_ID, USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status, role_layer, team_parent_session_id, handoff_state)
     VALUES (?, ?, 'team', '{}', 'idle', 'executor', 'parent-1', 'running')`,
    [TEAM_SESSION_ID, USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'cron', '{"source":"cron"}', 'idle')`,
    [CRON_SESSION_ID, USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'channel', '{"source":"channel"}', 'idle')`,
    [CHANNEL_SESSION_ID, USER_ID],
  );
});

afterAll(async () => {
  await dbModule.closeDb();
});

function run(input: Record<string, unknown>, sessionId = SESSION_ID): Promise<string> {
  return admin.runSkillManageTool({
    userId: USER_ID,
    sessionId,
    input: admin.skillManageInputSchema.parse(input),
  });
}

function seedInstalledSkill(skillId: string, enabled: 0 | 1 = 1): void {
  const now = Date.now();
  dbModule.sqliteRun(
    `INSERT INTO installed_skills
      (skill_id, user_id, source_id, manifest_json, granted_permissions_json, enabled, installed_at, updated_at)
     VALUES (?, ?, 'src-a', ?, '[]', ?, ?, ?)`,
    [skillId, USER_ID, JSON.stringify(manifestFor(skillId)), enabled, now, now],
  );
}

function readEnabled(skillId: string): number | undefined {
  return dbModule.sqliteGet<{ enabled: number }>(
    'SELECT enabled FROM installed_skills WHERE skill_id = ? AND user_id = ?',
    [skillId, USER_ID],
  )?.enabled;
}

describe('skill_manage · 契约', () => {
  it('工具名常量与定义一致（防漂移）', () => {
    expect(admin.SKILL_MANAGE_TOOL_NAME).toBe('skill_manage');
    expect(admin.skillManageToolDefinition.name).toBe(admin.SKILL_MANAGE_TOOL_NAME);
  });

  it('输入 schema：list / resync 免参；其余动作需要 skillId', () => {
    expect(admin.skillManageInputSchema.safeParse({ action: 'list' }).success).toBe(true);
    expect(admin.skillManageInputSchema.safeParse({ action: 'resync' }).success).toBe(true);
    expect(admin.skillManageInputSchema.safeParse({ action: 'install' }).success).toBe(false);
    expect(admin.skillManageInputSchema.safeParse({ action: 'uninstall' }).success).toBe(false);
    expect(
      admin.skillManageInputSchema.safeParse({ action: 'install', skillId: 'demo' }).success,
    ).toBe(true);
  });
});

describe('skill_manage · list / install', () => {
  it('list 空库返回 0 条', async () => {
    const output = await run({ action: 'list' });
    expect(JSON.parse(output)).toMatchObject({ ok: true, action: 'list', count: 0 });
  });

  it('install 走注册源客户端并落库，结果含声明权限与内嵌 MCP 标记', async () => {
    registryMock.installMock.mockResolvedValue({
      skillId: 'demo',
      sourceId: 'src-a',
      manifest: manifestFor('demo', {
        mcp: { id: 'demo-mcp', transport: 'stdio', command: 'npx', args: ['-y', 'demo-mcp'] },
      }),
    });

    const output = await run({ action: 'install', skillId: 'demo', sourceId: 'src-a' });
    const parsed = JSON.parse(output) as {
      ok: boolean;
      skill: {
        skillId: string;
        sourceId: string;
        enabled: boolean;
        hasMcp: boolean;
        declaredPermissions: unknown[];
      };
    };
    expect(parsed).toMatchObject({ ok: true });
    expect(parsed.skill).toMatchObject({
      skillId: 'demo',
      sourceId: 'src-a',
      enabled: true,
      hasMcp: true,
    });
    expect(parsed.skill.declaredPermissions).toHaveLength(1);
    expect(registryMock.installMock).toHaveBeenCalledWith('demo', {
      sourceId: 'src-a',
      skipSignatureVerification: true,
    });
    expect(readEnabled('demo')).toBe(1);
  });

  it('install 支持 github: 前缀技能（拉取 SKILL.md 并落库）', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://raw.githubusercontent.com/owner/repo/main/skills/demo/SKILL.md') {
        return new Response(
          '---\nname: Demo Skill\ndescription: From GitHub\nlicense: Apache-2.0\n---\n# Demo\n',
          { status: 200, headers: { 'content-type': 'text/markdown' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    try {
      const output = await run({ action: 'install', skillId: 'github:owner/repo/skills/demo' });
      const parsed = JSON.parse(output) as {
        ok: boolean;
        skill: { skillId: string; sourceId: string; enabled: boolean; displayName: string };
      };
      expect(parsed).toMatchObject({
        ok: true,
        skill: {
          skillId: 'github:owner/repo/skills/demo',
          sourceId: 'github:owner/repo',
          enabled: true,
          displayName: 'Demo Skill',
        },
      });
      expect(registryMock.installMock).not.toHaveBeenCalled();
      const row = dbModule.sqliteGet<{ source_id: string; manifest_json: string }>(
        'SELECT source_id, manifest_json FROM installed_skills WHERE skill_id = ? AND user_id = ?',
        ['github:owner/repo/skills/demo', USER_ID],
      );
      expect(row?.source_id).toBe('github:owner/repo');
      expect(JSON.parse(row?.manifest_json ?? '{}')).toMatchObject({
        id: 'github:owner/repo/skills/demo',
        name: 'Demo Skill',
        description: 'From GitHub',
        license: 'Apache-2.0',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('install 支持 claude-marketplace: 前缀技能（从市场目录解析并落库）', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('marketplace.json')) {
        return new Response(
          JSON.stringify({
            plugins: [
              {
                name: 'demo-plugin',
                description: 'Demo marketplace plugin',
                category: 'development',
                author: { name: 'Anthropic' },
                homepage: 'https://github.com/anthropics/demo-plugin',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    try {
      const output = await run({
        action: 'install',
        skillId: 'claude-marketplace:anthropics-official/demo-plugin',
      });
      const parsed = JSON.parse(output) as {
        ok: boolean;
        skill: { skillId: string; sourceId: string; enabled: boolean; displayName: string };
      };
      expect(parsed).toMatchObject({
        ok: true,
        skill: {
          skillId: 'claude-marketplace:anthropics-official/demo-plugin',
          sourceId: 'claude-marketplace:anthropics-official',
          enabled: true,
          displayName: 'demo-plugin',
        },
      });
      expect(registryMock.installMock).not.toHaveBeenCalled();
      const row = dbModule.sqliteGet<{ source_id: string; manifest_json: string }>(
        'SELECT source_id, manifest_json FROM installed_skills WHERE skill_id = ? AND user_id = ?',
        ['claude-marketplace:anthropics-official/demo-plugin', USER_ID],
      );
      expect(row?.source_id).toBe('claude-marketplace:anthropics-official');
      expect(JSON.parse(row?.manifest_json ?? '{}')).toMatchObject({
        capabilities: ['claude-plugin'],
        description: 'Demo marketplace plugin',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('install 的 claude-marketplace: 技能不存在时报错', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ plugins: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await expect(
        run({ action: 'install', skillId: 'claude-marketplace:anthropics-official/missing' }),
      ).rejects.toThrow(/目标技能不存在或已下架/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('list 展示已安装技能摘要（含 hasMcp）', async () => {
    seedInstalledSkill('plain');
    dbModule.sqliteRun(
      `INSERT INTO installed_skills
        (skill_id, user_id, source_id, manifest_json, granted_permissions_json, enabled, installed_at, updated_at)
       VALUES ('with-mcp', ?, 'src-a', ?, '[]', 1, 1, 1)`,
      [
        USER_ID,
        JSON.stringify(
          manifestFor('with-mcp', { mcp: { id: 'x', transport: 'sse', url: 'https://x.dev' } }),
        ),
      ],
    );

    const parsed = JSON.parse(await run({ action: 'list' })) as {
      count: number;
      skills: Array<{ skillId: string; hasMcp: boolean }>;
    };
    expect(parsed.count).toBe(2);
    const byId = new Map(parsed.skills.map((skill) => [skill.skillId, skill]));
    expect(byId.get('with-mcp')?.hasMcp).toBe(true);
    expect(byId.get('plain')?.hasMcp).toBe(false);
  });
});

describe('skill_manage · search / local', () => {
  it('search 合并已配置注册源与内置目录（github / claude-marketplace）', async () => {
    registryMock.searchMock.mockResolvedValue([
      {
        id: 'src-skill',
        name: 'src-skill',
        displayName: 'Registry Skill',
        version: '1.0.0',
        description: 'demo from registry',
        category: 'other',
        sourceId: 'src-a',
      },
    ]);
    builtInCatalogMock.mockResolvedValue([
      {
        id: 'github:owner/repo/skills/demo',
        name: 'demo',
        displayName: 'Demo Skill',
        version: '1.0.0',
        description: 'demo from github',
        category: 'other',
        sourceId: 'github:owner/repo',
      },
      {
        id: 'claude-marketplace:anthropics-official/demo-plugin',
        name: 'demo-plugin',
        displayName: 'demo-plugin',
        version: '1.0.0',
        description: 'demo from marketplace',
        category: 'other',
        sourceId: 'claude-marketplace:anthropics-official',
      },
    ]);

    const parsed = JSON.parse(await run({ action: 'search', query: 'demo' })) as {
      ok: boolean;
      count: number;
      results: Array<{ skillId: string; sourceId: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.count).toBe(3);
    expect(parsed.results.map((entry) => entry.skillId)).toEqual([
      'src-skill',
      'github:owner/repo/skills/demo',
      'claude-marketplace:anthropics-official/demo-plugin',
    ]);
    expect(builtInCatalogMock).toHaveBeenCalledWith({ query: 'demo' });
  });

  it('install 支持 local:<目录路径> 技能（工作区内 skill.yaml）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openawork-local-skill-'));
    try {
      writeFileSync(
        join(dir, 'skill.yaml'),
        [
          'apiVersion: agent-skill/v1',
          'id: local-demo',
          'name: local-demo',
          'displayName: Local Demo',
          'version: 1.0.0',
          'description: Local demo skill',
          'capabilities: []',
          'permissions: []',
          '',
        ].join('\n'),
      );

      const output = await run({ action: 'install', skillId: `local:${dir}` });
      const parsed = JSON.parse(output) as {
        ok: boolean;
        skill: { skillId: string; sourceId: string; enabled: boolean; displayName: string };
      };
      expect(parsed).toMatchObject({
        ok: true,
        skill: {
          skillId: 'local-demo',
          sourceId: 'local-workspace',
          enabled: true,
          displayName: 'Local Demo',
        },
      });
      expect(registryMock.installMock).not.toHaveBeenCalled();
      const row = dbModule.sqliteGet<{ source_id: string; manifest_json: string }>(
        'SELECT source_id, manifest_json FROM installed_skills WHERE skill_id = ? AND user_id = ?',
        ['local-demo', USER_ID],
      );
      expect(row?.source_id).toBe('local-workspace');
      expect(JSON.parse(row?.manifest_json ?? '{}')).toMatchObject({
        id: 'local-demo',
        description: 'Local demo skill',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('install 支持 local:<目录路径> 的 SKILL.md-only 技能（无 skill.yaml）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openawork-local-skill-md-'));
    try {
      writeFileSync(
        join(dir, 'SKILL.md'),
        [
          '---',
          'name: local-md-demo',
          'description: SKILL.md local demo',
          'license: Apache-2.0',
          '---',
          '',
          '# Local MD Demo',
          '',
          'Body instructions.',
          '',
        ].join('\n'),
      );

      const output = await run({ action: 'install', skillId: `local:${dir}` });
      const parsed = JSON.parse(output) as {
        ok: boolean;
        skill: {
          skillId: string;
          sourceId: string;
          enabled: boolean;
          displayName: string;
          description: string;
        };
      };
      expect(parsed).toMatchObject({
        ok: true,
        skill: {
          skillId: 'local-workspace:local-md-demo',
          sourceId: 'local-workspace',
          enabled: true,
          displayName: 'local-md-demo',
          description: 'SKILL.md local demo',
        },
      });
      expect(registryMock.installMock).not.toHaveBeenCalled();
      const row = dbModule.sqliteGet<{ source_id: string; manifest_json: string }>(
        'SELECT source_id, manifest_json FROM installed_skills WHERE skill_id = ? AND user_id = ?',
        ['local-workspace:local-md-demo', USER_ID],
      );
      expect(row?.source_id).toBe('local-workspace');
      expect(JSON.parse(row?.manifest_json ?? '{}')).toMatchObject({
        id: 'local-workspace:local-md-demo',
        name: 'local-md-demo',
        descriptionForModel: '# Local MD Demo\n\nBody instructions.',
        references: [{ path: join(dir, 'SKILL.md'), loadAt: 'activation' }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('install 的 local: 缺少目录路径时报错', async () => {
    await expect(run({ action: 'install', skillId: 'local:' })).rejects.toThrow(
      /本地技能目录参数无效/,
    );
  });

  it('resync 立即同步本机系统技能目录并返回统计', async () => {
    systemSkillsMock.syncSystemSkillsForUserMock.mockResolvedValue({
      added: 2,
      updated: 1,
      removed: 0,
      total: 3,
    });

    const parsed = JSON.parse(await run({ action: 'resync' })) as {
      ok: boolean;
      action: string;
      added: number;
      updated: number;
      removed: number;
      total: number;
    };
    expect(parsed).toMatchObject({
      ok: true,
      action: 'resync',
      added: 2,
      updated: 1,
      removed: 0,
      total: 3,
    });
    expect(systemSkillsMock.syncSystemSkillsForUserMock).toHaveBeenCalledWith(USER_ID);
  });

  it('scope=session 的 resync 返回明确不支持提示', async () => {
    const parsed = JSON.parse(await run({ action: 'resync', scope: 'session' })) as {
      ok: boolean;
      error: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('不支持 resync');
    expect(systemSkillsMock.syncSystemSkillsForUserMock).not.toHaveBeenCalled();
  });
});

describe('skill_manage · uninstall / enable / disable', () => {
  it('uninstall 删除技能；未安装报错', async () => {
    seedInstalledSkill('demo');
    const output = await run({ action: 'uninstall', skillId: 'demo' });
    expect(JSON.parse(output)).toMatchObject({ ok: true, action: 'uninstall', removed: true });
    expect(readEnabled('demo')).toBeUndefined();
    await expect(run({ action: 'uninstall', skillId: 'demo' })).rejects.toThrow(/尚未安装/);
  });

  it('disable / enable 切换启用态；未安装报错', async () => {
    seedInstalledSkill('demo', 1);

    const disabled = JSON.parse(await run({ action: 'disable', skillId: 'demo' })) as {
      skill: { enabled: boolean };
    };
    expect(disabled.skill.enabled).toBe(false);
    expect(readEnabled('demo')).toBe(0);

    const enabled = JSON.parse(await run({ action: 'enable', skillId: 'demo' })) as {
      skill: { enabled: boolean };
    };
    expect(enabled.skill.enabled).toBe(true);
    expect(readEnabled('demo')).toBe(1);

    await expect(run({ action: 'disable', skillId: 'missing' })).rejects.toThrow(/尚未安装/);
  });
});

describe('skill_manage · 会话守卫', () => {
  it('team / cron / channel 会话拒绝所有动作', async () => {
    await expect(run({ action: 'list' }, TEAM_SESSION_ID)).rejects.toThrow(/团队会话/);
    await expect(run({ action: 'list' }, CRON_SESSION_ID)).rejects.toThrow(/定时任务/);
    await expect(run({ action: 'list' }, CHANNEL_SESSION_ID)).rejects.toThrow(/消息渠道/);
  });

  it('resolveSkillManageSessionDenial：team 元数据 / 普通会话 / 缺行', () => {
    expect(
      admin.resolveSkillManageSessionDenial({
        metadata_json: JSON.stringify({ teamWorkspaceId: 'ws-1' }),
        role_layer: null,
        team_parent_session_id: null,
        handoff_state: null,
      }),
    ).toContain('团队会话');
    expect(
      admin.resolveSkillManageSessionDenial({
        metadata_json: '{}',
        role_layer: null,
        team_parent_session_id: null,
        handoff_state: null,
      }),
    ).toBeNull();
    expect(admin.resolveSkillManageSessionDenial(null)).toContain('已拒绝');
  });
});
