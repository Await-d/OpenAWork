/**
 * 能力目录去重（回归）：同名技能在 `/` 候选列表与系统提示词能力目录里重复出现。
 *
 * 根因不是「某一层忘了 dedupe」，而是**身份键错配**：技能在持久化层的身份是安装
 * 实例（`installed_skills.skill_id`，系统扫描技能更直接是绝对目录路径），而它在
 * 展示与注入里的语义身份是「名字」。同一技能有两个副本（多个扫描根、磁盘 vs 内置、
 * 默认播种 vs 磁盘）时，就合法地变成两条能力。
 *
 * 判定标准与优先级只在 `@openAwork/shared` 的 `capability-dedupe` 里维护一份，
 * 本文件只验证网关侧接入点（`buildCapabilitiesForUser`）确实让**所有**下游收敛：
 * `/capabilities`（展示）、`buildCapabilityContext`（注入）。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityDescriptor } from '@openAwork/shared';
import { normalizeCapabilityLabel } from '@openAwork/shared';
import type * as AuthModule from '../../infra/auth.js';
import type * as CapabilitiesModule from '../../routes/capabilities.js';
import type * as DbModule from '../../infra/db.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let capabilities: typeof CapabilitiesModule;
let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;

const USER_ID = 'u-capabilities-dedupe';

function seedInstalledSkill(skillId: string, name: string, enabled = 1): void {
  const now = Date.now();
  dbModule.sqliteRun(
    `INSERT INTO installed_skills
       (skill_id, user_id, source_id, manifest_json, granted_permissions_json, enabled, installed_at, updated_at)
     VALUES (?, ?, 'test-source', ?, '[]', ?, ?, ?)`,
    [
      skillId,
      USER_ID,
      JSON.stringify({
        id: skillId,
        name,
        displayName: name,
        description: `${name} 的测试用清单`,
        capabilities: ['cap.test'],
      }),
      enabled,
      now,
      now,
    ],
  );
}

/** 按归一化 label 取同名技能条目 —— 与去重判定用的是同一套归一化。 */
function skillsNamed(caps: readonly CapabilityDescriptor[], label: string): CapabilityDescriptor[] {
  const target = normalizeCapabilityLabel(label);
  return caps.filter(
    (capability) =>
      capability.kind === 'skill' && normalizeCapabilityLabel(capability.label) === target,
  );
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  const auth = await import('../../infra/auth.js');
  authPlugin = auth.default;
  const requestWorkflow = await import('../../runtime/request-workflow.js');
  requestWorkflowPlugin = requestWorkflow.default;
  capabilities = await import('../../routes/capabilities.js');
});

afterAll(async () => {
  await dbModule.closeDb();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM installed_skills', []);
  dbModule.sqliteRun('DELETE FROM chat_workspace_skill_selections', []);
  dbModule.sqliteRun('DELETE FROM chat_workspace_skill_configured', []);
  dbModule.sqliteRun('DELETE FROM chat_session_skill_overrides', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(capabilities.capabilitiesRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.com` })}`;
}

describe('能力目录去重', () => {
  it('同一技能的两个安装实例（同 source、同名、不同 skill_id）只保留一条', () => {
    seedInstalledSkill('local-system:/root/.agents/skills/tdd', 'tdd');
    seedInstalledSkill('local-system:/root/.claude/skills/tdd', 'tdd');

    const caps = capabilities.listCapabilitiesForUser(USER_ID);

    const entries = skillsNamed(caps, 'tdd');
    expect(entries).toHaveLength(1);
    // 同来源时由 id 字典序裁决，保证结果与扫描顺序无关。
    expect(entries[0]?.id).toBe('local-system:/root/.agents/skills/tdd');

    // 重复明细两条都还在库里（去重只作用于能力视图，不删安装记录）。
    const rows = dbModule.sqliteAll<{ skill_id: string }>(
      'SELECT skill_id FROM installed_skills WHERE user_id = ? AND skill_id LIKE ?',
      [USER_ID, '%tdd'],
    );
    expect(rows.map((row) => row.skill_id).sort()).toEqual([
      'local-system:/root/.agents/skills/tdd',
      'local-system:/root/.claude/skills/tdd',
    ]);
  });

  it('磁盘安装与内置同名（skill-creator）折叠为一条，保留用户安装的那份', () => {
    seedInstalledSkill('local-system:/root/.claude/skills/skill-creator', 'skill-creator');

    const caps = capabilities.listCapabilitiesForUser(USER_ID);

    const entries = skillsNamed(caps, 'skill-creator');
    expect(entries).toHaveLength(1);
    // installed 优先于 builtin，否则用户装的那份会被内置版静默顶掉。
    expect(entries[0]?.source).toBe('installed');
    expect(entries[0]?.id).toBe('local-system:/root/.claude/skills/skill-creator');
  });

  it('label 仅大小写/分隔符差异也算同名（默认播种 vs 磁盘扫描）', () => {
    seedInstalledSkill(
      'github:Await-d/agentdocs-orchestrator/agentdocs-orchestrator',
      'Agentdocs Orchestrator',
    );
    seedInstalledSkill(
      'local-system:/root/.claude/skills/agentdocs-orchestrator',
      'agentdocs_orchestrator',
    );

    const caps = capabilities.listCapabilitiesForUser(USER_ID);

    const entries = skillsNamed(caps, 'Agentdocs Orchestrator');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe('github:Await-d/agentdocs-orchestrator/agentdocs-orchestrator');
  });

  it('提示词注入侧同样不重复（能力目录只出现最后一次名字）', () => {
    seedInstalledSkill('local-system:/root/.agents/skills/zz-dedupe-probe', 'zz-dedupe-probe');
    seedInstalledSkill('local-system:/root/.claude/skills/zz-dedupe-probe', 'zz-dedupe-probe');

    const context = capabilities.buildCapabilityContext(USER_ID);

    expect(context).toContain('zz-dedupe-probe');
    expect(countOccurrences(context, 'zz-dedupe-probe')).toBe(1);
  });

  it('能力目录已折叠：同名组内不会再有两条（按 label 归一分组全量校验）', () => {
    seedInstalledSkill('local-system:/root/.agents/skills/zz-dedupe-alpha', 'zz-dedupe-alpha');
    seedInstalledSkill('local-system:/root/.claude/skills/zz-dedupe-alpha', 'zz-dedupe-alpha');
    seedInstalledSkill('local-system:/root/.claude/skills/skill-creator', 'skill-creator');

    const caps = capabilities.listCapabilitiesForUser(USER_ID);

    const seen = new Map<string, number>();
    for (const capability of caps) {
      const key = `${capability.kind}\u0000${normalizeCapabilityLabel(capability.label)}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    const duplicated = [...seen.entries()].filter(([, count]) => count > 1);

    expect(duplicated).toEqual([]);
  });

  it('/capabilities 路由返回的也是折叠后的集合', async () => {
    seedInstalledSkill('local-system:/root/.agents/skills/zz-route-probe', 'zz-route-probe');
    seedInstalledSkill('local-system:/root/.claude/skills/zz-route-probe', 'zz-route-probe');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/capabilities',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { capabilities: CapabilityDescriptor[] };
      expect(skillsNamed(body.capabilities, 'zz-route-probe')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});
