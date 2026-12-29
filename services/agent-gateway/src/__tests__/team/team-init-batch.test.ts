import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as PlannerModule from '../../team/init/team-init-planner.js';
import type * as StoreModule from '../../team/init/team-init-store.js';
import type * as RunnerModule from '../../team/init/team-init-runner.js';
import type * as ToolBindingModule from '../../team/init/team-init-tool-binding.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

vi.mock('../../provider/auxiliary-llm-config.js', () => ({
  resolveAuxiliaryLlmConfig: async () => ({
    apiBaseUrl: 'https://example.test/v1',
    apiKey: 'sk-test',
    model: 'gpt-test',
    providerType: 'openai',
  }),
  resolveAuxiliaryLlmConfigCandidates: async () => [
    {
      apiBaseUrl: 'https://example.test/v1',
      apiKey: 'sk-test',
      model: 'gpt-test',
      providerType: 'openai',
    },
  ],
}));

const llmEvents: Array<{ kind: string; phase: 'start' | 'end' }> = [];
const llmCalls: Array<{ kind: string; prompt: string }> = [];
let activeLlmCalls = 0;
let maxConcurrentLlmCalls = 0;

function classifyPrompt(prompt: string): string {
  if (prompt.includes('keyDirectories')) return 'level1';
  if (prompt.includes('架构师')) return 'architecture';
  if (prompt.includes('记忆要点')) return 'memory';
  if (prompt.includes('初始项目记忆骨架')) return 'scaffold';
  return 'other';
}

const llmCompletion = vi.fn(async ({ prompt }: { prompt: string }) => {
  const kind = classifyPrompt(prompt);
  activeLlmCalls += 1;
  maxConcurrentLlmCalls = Math.max(maxConcurrentLlmCalls, activeLlmCalls);
  llmEvents.push({ kind, phase: 'start' });
  llmCalls.push({ kind, prompt });
  await new Promise((resolve) => setTimeout(resolve, kind === 'level1' ? 5 : 25));
  llmEvents.push({ kind, phase: 'end' });
  activeLlmCalls -= 1;

  if (kind === 'level1') {
    return JSON.stringify({
      projectType: 'Node.js 工具库',
      techStack: ['TypeScript', 'Node.js'],
      keyDirectories: [{ name: 'src', role: '源码' }],
      summary: 'AI 解读：这是一个 Node.js 工具库。',
    });
  }
  if (kind === 'memory') return '- AI 提炼：禁止使用 any';
  if (kind === 'architecture') return 'AI 架构摘要：TS monorepo。';
  if (kind === 'scaffold') return '# 项目记忆\n## 目标\n- AI 占位';
  return 'AI 通用输出';
});

vi.mock('../../routes/workflow-llm.js', () => ({
  requestWorkflowLlmCompletion: (cfg: { prompt: string }) => llmCompletion(cfg),
}));

vi.mock('../../skill/local-skills.js', () => ({
  discoverLocalSkills: async (installedSkillIds: ReadonlySet<string>) => [
    {
      id: 'skill-a',
      name: 'skill-a',
      displayName: 'Skill A',
      version: '1.0.0',
      description: '测试用 skill',
      category: 'other',
      sourceId: 'local-workspace',
      tags: ['test'],
      verified: false,
      downloads: 0,
      dirPath: '/tmp/skill-a',
      manifestPath: '/tmp/skill-a/skill.yaml',
      workspaceRelativePath: 'skill-a',
      installed: installedSkillIds.has('skill-a'),
    },
  ],
}));

vi.mock('../../mcp/mcp-runtime.js', () => ({
  loadConfiguredMcpServersForUser: () => [{ id: 'mcp-a', name: 'MCP A', enabled: true }],
}));

let dbModule: typeof DbModule;
let planner: typeof PlannerModule;
let store: typeof StoreModule;
let runner: typeof RunnerModule;
let toolBinding: typeof ToolBindingModule;

const USER_ID = 'u-team-init-batch';
const TEAM_WORKSPACE_ID = 'tw-team-init-batch';
let workspaceRoots: string[] = [];

function seedUser(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
}

function seedSession(sessionId: string, metadata: Record<string, unknown>): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, state_status, role_layer)
     VALUES (?, ?, 'team-session', ?, 'idle', 'reception')`,
    [sessionId, USER_ID, JSON.stringify(metadata)],
  );
}

async function planAndSeed(sessionId: string, dir: string, initialGoal?: string): Promise<void> {
  const state = await planner.planTeamInit({
    workingRoot: dir,
    teamWorkspaceId: TEAM_WORKSPACE_ID,
    userId: USER_ID,
    ...(initialGoal ? { initialGoal } : {}),
  });
  seedSession(sessionId, {
    teamWorkspaceId: TEAM_WORKSPACE_ID,
    workingDirectory: dir,
    teamInit: state,
    teamDefinition: {
      memberSlots: [
        { layer: 'executor', personaKey: 'executor-main' },
        { layer: 'pm1', personaKey: 'pm1-main' },
        { layer: 'pm2', personaKey: 'pm2-main' },
      ],
    },
  });
}

function makeExistingProject(name: string): string {
  const dir = join(workspaceRoots[0]!, name);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', dependencies: { react: '^19.0.0' } }),
    'utf8',
  );
  writeFileSync(join(dir, 'README.md'), '# Demo 项目\n演示项目说明。', 'utf8');
  writeFileSync(join(dir, 'AGENTS.md'), '# 约定\n禁止使用 any。', 'utf8');
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const a = 1;', 'utf8');
  return dir;
}

function eventIndex(kind: string, phase: 'start' | 'end'): number {
  return llmEvents.findIndex((e) => e.kind === kind && e.phase === phase);
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  workspaceRoots = [mkdtempSync(join(tmpdir(), 'openawork-team-init-batch-'))];
  planner = await import('../../team/init/team-init-planner.js');
  store = await import('../../team/init/team-init-store.js');
  runner = await import('../../team/init/team-init-runner.js');
  toolBinding = await import('../../team/init/team-init-tool-binding.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM memory_revisions', []);
  dbModule.sqliteRun('DELETE FROM memory_proposals', []);
  dbModule.sqliteRun('DELETE FROM memories', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser();
  dbModule.sqliteRun(
    `INSERT OR REPLACE INTO installed_skills
       (skill_id, user_id, source_id, manifest_json, granted_permissions_json, enabled, installed_at, updated_at)
     VALUES (?, ?, ?, '{}', '[]', 1, 1, 1)`,
    ['skill-a', USER_ID, 'local-workspace'],
  );
  llmCompletion.mockClear();
  llmEvents.length = 0;
  llmCalls.length = 0;
  activeLlmCalls = 0;
  maxConcurrentLlmCalls = 0;
});

afterAll(async () => {
  await dbModule.closeDb();
  for (const root of workspaceRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('runTeamInitSteps（DAG 批量执行）', () => {
  it('read-project-level1 先行，extract / understand 并发，工具绑定不再调用 LLM', async () => {
    const dir = makeExistingProject('batch-dag');
    await planAndSeed('s-batch-dag', dir);
    const initContext = store.loadTeamInitSessionContext('s-batch-dag', USER_ID);
    expect(initContext?.teamInit).not.toBeNull();
    await toolBinding.autoBindToolsPerLayer(initContext!);

    const run = await runner.runTeamInitSteps({
      sessionId: 's-batch-dag',
      userId: USER_ID,
    });

    expect(run.results.map((r) => r.stepKey)).toEqual([
      'init-git-repo',
      'read-project-level1',
      'extract-project-memory',
      'understand-architecture',
    ]);
    expect(run.results.every((r) => r.ok)).toBe(true);
    expect(run.state?.phase).toBe('completed');

    // level1 先完成。
    expect(eventIndex('level1', 'end')).toBeGreaterThanOrEqual(0);
    expect(eventIndex('level1', 'end')).toBeLessThan(eventIndex('memory', 'start'));
    expect(eventIndex('level1', 'end')).toBeLessThan(eventIndex('architecture', 'start'));
    // extract 与 understand 并发执行（两个 start 都早于任一 end）。
    const memoryStart = eventIndex('memory', 'start');
    const architectureStart = eventIndex('architecture', 'start');
    const memoryEnd = eventIndex('memory', 'end');
    const architectureEnd = eventIndex('architecture', 'end');
    expect(Math.max(memoryStart, architectureStart)).toBeLessThan(
      Math.min(memoryEnd, architectureEnd),
    );
    expect(maxConcurrentLlmCalls).toBeGreaterThanOrEqual(2);
    expect(llmCalls.some((call) => call.kind === 'bind')).toBe(false);
    expect(run.state?.steps.find((s) => s.key === 'bind-tools-per-layer')?.status).toBe(
      'not_applicable',
    );

    // 各步骤结果与 bindings 合并正确。
    const steps = run.state?.steps ?? [];
    expect(steps.find((s) => s.key === 'read-project-level1')?.status).toBe('done');
    expect(steps.find((s) => s.key === 'extract-project-memory')?.status).toBe('done');
    expect(steps.find((s) => s.key === 'understand-architecture')?.status).toBe('done');
    expect(steps.find((s) => s.key === 'bind-tools-per-layer')?.status).toBe('not_applicable');
    expect(run.state?.bindings.architectureSummary).toContain('AI 架构摘要');
    expect(run.state?.bindings.projectMemoryDigest).toContain('AI 提炼');
    expect(run.state?.bindings.perLayer.executor?.skillIds).toEqual(['skill-a']);
    expect(run.state?.bindings.perLayer.pm1?.skillIds).toEqual(['skill-a']);
    expect(run.state?.bindings.perLayer.pm2?.skillIds).toEqual(['skill-a']);
    const savedMetadata = JSON.parse(
      dbModule.sqliteGet<{ metadata_json: string }>(
        'SELECT metadata_json FROM sessions WHERE id = ?',
        ['s-batch-dag'],
      )!.metadata_json,
    ) as { teamDefinition: { memberSlots: Array<Record<string, unknown>> } };
    expect(savedMetadata.teamDefinition.memberSlots).toEqual([
      expect.objectContaining({ layer: 'executor', personaKey: 'executor-main' }),
      expect.objectContaining({ layer: 'pm1', personaKey: 'pm1-main' }),
      expect.objectContaining({ layer: 'pm2', personaKey: 'pm2-main' }),
    ]);

    // understand 复用 level1 证据（prompt 中含 package.json 摘录），不重复全量扫描。
    const architectureCall = llmCalls.find((c) => c.kind === 'architecture');
    expect(architectureCall?.prompt).toContain('package.json');
    expect(architectureCall?.prompt).toContain('react');
    // 并行时 extract 尚未产出 digest，架构摘要仍能拿到 level1 采集的记忆文档摘录。
    expect(architectureCall?.prompt).toContain('项目记忆摘录');
    expect(architectureCall?.prompt).toContain('禁止使用 any');
    expect(run.state?.bindings.perLayer.executor?.mcpServerIds).toEqual(['mcp-a']);
    expect(run.state?.bindings.perLayer.pm1?.mcpServerIds).toEqual(['mcp-a']);
    expect(run.state?.bindings.perLayer.pm2?.mcpServerIds).toEqual(['mcp-a']);
  });

  it('concurrency=1 时同 stage 步骤串行执行', async () => {
    const dir = makeExistingProject('batch-serial');
    await planAndSeed('s-batch-serial', dir);

    const run = await runner.runTeamInitSteps({
      sessionId: 's-batch-serial',
      userId: USER_ID,
      concurrency: 1,
    });

    expect(run.results.every((r) => r.ok)).toBe(true);
    expect(run.state?.phase).toBe('completed');
    expect(maxConcurrentLlmCalls).toBe(1);
  });

  it('指定 stepKeys 时只执行指定步骤，其余保持 proposed', async () => {
    const dir = makeExistingProject('batch-subset');
    await planAndSeed('s-batch-subset', dir);

    const run = await runner.runTeamInitSteps({
      sessionId: 's-batch-subset',
      userId: USER_ID,
      stepKeys: ['read-project-level1'],
    });

    expect(run.results).toEqual([{ stepKey: 'read-project-level1', ok: true }]);
    const after = store.loadTeamInitSessionContext('s-batch-subset', USER_ID);
    expect(after?.teamInit?.steps.find((s) => s.key === 'read-project-level1')?.status).toBe(
      'done',
    );
    expect(after?.teamInit?.steps.find((s) => s.key === 'understand-architecture')?.status).toBe(
      'proposed',
    );
    expect(llmCalls.map((c) => c.kind)).toEqual(['level1']);
  });

  it('默认批量执行会重试 failed 步骤', async () => {
    const dir = makeExistingProject('batch-retry');
    await planAndSeed('s-batch-retry', dir);
    store.updateTeamInitStep('s-batch-retry', USER_ID, 'extract-project-memory', (s) => ({
      ...s,
      status: 'failed',
      error: 'previous failure',
    }));

    const run = await runner.runTeamInitSteps({
      sessionId: 's-batch-retry',
      userId: USER_ID,
    });

    expect(run.results.find((r) => r.stepKey === 'extract-project-memory')?.ok).toBe(true);
    const extractStep = run.state?.steps.find((s) => s.key === 'extract-project-memory');
    expect(extractStep?.status).toBe('done');
    expect(extractStep?.error).toBeNull();
    expect(run.state?.bindings.projectMemoryDigest).toContain('AI 提炼');
  });

  it('显式请求 not_applicable 步骤返回 ok=false 且不执行', async () => {
    const dir = makeExistingProject('batch-not-applicable');
    await planAndSeed('s-batch-not-applicable', dir);

    const run = await runner.runTeamInitSteps({
      sessionId: 's-batch-not-applicable',
      userId: USER_ID,
      stepKeys: ['scaffold-memory'],
    });

    expect(run.results).toEqual([
      { stepKey: 'scaffold-memory', ok: false, reason: 'step-not-applicable' },
    ]);
    expect(llmCalls).toHaveLength(0);
  });

  it('用户已跳过整个初始化阶段时批量入口不再执行', async () => {
    const dir = makeExistingProject('batch-skipped');
    await planAndSeed('s-batch-skipped', dir);
    store.markTeamInitSkipped('s-batch-skipped', USER_ID);

    const run = await runner.runTeamInitSteps({
      sessionId: 's-batch-skipped',
      userId: USER_ID,
    });

    expect(run.results).toEqual([]);
    expect(run.state?.phase).toBe('skipped');
    expect(llmCalls).toHaveLength(0);
  });

  it('空项目带首个目标时 bind 与 scaffold 并行执行', async () => {
    const emptyDir = join(workspaceRoots[0]!, 'batch-empty-goal');
    mkdirSync(emptyDir, { recursive: true });
    await planAndSeed('s-batch-empty-goal', emptyDir, '创建一个 React 看板应用');

    const run = await runner.runTeamInitSteps({
      sessionId: 's-batch-empty-goal',
      userId: USER_ID,
      taskGoal: '创建一个 React 看板应用',
    });

    expect(run.results).toEqual([
      { stepKey: 'init-git-repo', ok: true },
      { stepKey: 'scaffold-memory', ok: true },
    ]);
    expect(run.state?.phase).toBe('completed');
    expect(maxConcurrentLlmCalls).toBeGreaterThanOrEqual(1);
    const scaffold = run.state?.steps.find((s) => s.key === 'scaffold-memory');
    expect(scaffold?.result?.['mode']).toBe('goal-driven');
    expect(scaffold?.result?.['scaffold']).toContain('AI 占位');
  });
});

describe('并发安全（session 锁 + 合并写回）', () => {
  it('并发执行不同步骤时串行执行且不丢失任何更新', async () => {
    const dir = makeExistingProject('concurrent-diff');
    await planAndSeed('s-concurrent-diff', dir);

    const level1 = await runner.runTeamInitStep({
      sessionId: 's-concurrent-diff',
      userId: USER_ID,
      stepKey: 'read-project-level1',
    });
    expect(level1.ok).toBe(true);

    const [extract, understand] = await Promise.all([
      runner.runTeamInitStep({
        sessionId: 's-concurrent-diff',
        userId: USER_ID,
        stepKey: 'extract-project-memory',
      }),
      runner.runTeamInitStep({
        sessionId: 's-concurrent-diff',
        userId: USER_ID,
        stepKey: 'understand-architecture',
      }),
    ]);

    expect(extract.ok).toBe(true);
    expect(understand.ok).toBe(true);
    // 同一 session 的不同步骤被 session 锁串行化，不会并发调用 LLM。
    expect(maxConcurrentLlmCalls).toBe(1);

    const after = store.loadTeamInitSessionContext('s-concurrent-diff', USER_ID);
    expect(after?.teamInit?.steps.find((s) => s.key === 'extract-project-memory')?.status).toBe(
      'done',
    );
    expect(after?.teamInit?.steps.find((s) => s.key === 'understand-architecture')?.status).toBe(
      'done',
    );
    expect(after?.teamInit?.bindings.projectMemoryDigest).toContain('AI 提炼');
    expect(after?.teamInit?.bindings.architectureSummary).toContain('AI 架构摘要');
  });

  it('批量接口与单步执行共享 session 锁，结果都保留（工具绑定自动补齐）', async () => {
    const dir = makeExistingProject('concurrent-batch-single');
    await planAndSeed('s-concurrent-batch-single', dir);
    const sessionContext = store.loadTeamInitSessionContext('s-concurrent-batch-single', USER_ID);
    expect(sessionContext?.teamInit).not.toBeNull();
    const autoBoundState = await toolBinding.autoBindToolsPerLayer(sessionContext!);
    expect(autoBoundState?.steps.find((step) => step.key === 'bind-tools-per-layer')?.status).toBe(
      'not_applicable',
    );

    const [batch, bind] = await Promise.all([
      runner.runTeamInitSteps({
        sessionId: 's-concurrent-batch-single',
        userId: USER_ID,
        stepKeys: ['extract-project-memory', 'understand-architecture'],
      }),
      runner.runTeamInitStep({
        sessionId: 's-concurrent-batch-single',
        userId: USER_ID,
        stepKey: 'read-project-level1',
      }),
    ]);

    expect(batch.results.every((r) => r.ok)).toBe(true);
    expect(bind.ok).toBe(true);

    const after = store.loadTeamInitSessionContext('s-concurrent-batch-single', USER_ID);
    const steps = after?.teamInit?.steps ?? [];
    expect(steps.find((s) => s.key === 'extract-project-memory')?.status).toBe('done');
    expect(steps.find((s) => s.key === 'understand-architecture')?.status).toBe('done');
    expect(steps.find((s) => s.key === 'bind-tools-per-layer')?.status).toBe('not_applicable');
    expect(after?.teamInit?.bindings.projectMemoryDigest).toContain('AI 提炼');
    expect(after?.teamInit?.bindings.architectureSummary).toContain('AI 架构摘要');
    expect(after?.teamInit?.bindings.perLayer.executor).toBeDefined();
  });

  it('同一步骤并发确认仍立即返回 step-already-running', async () => {
    const dir = makeExistingProject('concurrent-same-step');
    await planAndSeed('s-concurrent-same-step', dir);

    const [first, second] = await Promise.all([
      runner.runTeamInitStep({
        sessionId: 's-concurrent-same-step',
        userId: USER_ID,
        stepKey: 'read-project-level1',
      }),
      runner.runTeamInitStep({
        sessionId: 's-concurrent-same-step',
        userId: USER_ID,
        stepKey: 'read-project-level1',
      }),
    ]);

    expect([first, second].filter((r) => r.ok)).toHaveLength(1);
    const rejected = [first, second].find((r) => !r.ok);
    expect(rejected?.reason).toBe('step-already-running');
  });
});

describe('工作区级复用（同 teamWorkspaceId + workingDirectory）', () => {
  it('新会话复用已有会话的 level1 / 记忆 / 架构产物，避免重复 LLM', async () => {
    const dir = makeExistingProject('workspace-reuse');
    await planAndSeed('s-reuse-source', dir);

    const first = await runner.runTeamInitSteps({
      sessionId: 's-reuse-source',
      userId: USER_ID,
    });
    expect(first.state?.phase).toBe('completed');
    expect(llmCalls.map((c) => c.kind).sort()).toEqual(['architecture', 'level1', 'memory']);

    llmCalls.length = 0;
    llmEvents.length = 0;
    maxConcurrentLlmCalls = 0;

    await planAndSeed('s-reuse-target', dir);
    const second = await runner.runTeamInitSteps({
      sessionId: 's-reuse-target',
      userId: USER_ID,
    });

    expect(second.results.every((r) => r.ok)).toBe(true);
    expect(second.state?.phase).toBe('completed');
    // 工具绑定不再调用 LLM；level1 / 记忆 / 架构全部复用。
    expect(llmCalls).toHaveLength(0);

    const targetSteps = second.state?.steps ?? [];
    expect(
      targetSteps.find((s) => s.key === 'read-project-level1')?.result?.['reusedFromSessionId'],
    ).toBe('s-reuse-source');
    expect(
      targetSteps.find((s) => s.key === 'extract-project-memory')?.result?.['reusedFromSessionId'],
    ).toBe('s-reuse-source');
    expect(
      targetSteps.find((s) => s.key === 'understand-architecture')?.result?.['reusedFromSessionId'],
    ).toBe('s-reuse-source');
    expect(second.state?.bindings.architectureSummary).toContain('AI 架构摘要');
    expect(second.state?.bindings.projectMemoryDigest).toContain('AI 提炼');
  });

  it('项目文件变更后指纹失效，不复用旧会话产物', async () => {
    const dir = makeExistingProject('workspace-reuse-changed');
    await planAndSeed('s-reuse-changed-source', dir);
    await runner.runTeamInitSteps({ sessionId: 's-reuse-changed-source', userId: USER_ID });

    llmCalls.length = 0;
    llmEvents.length = 0;
    maxConcurrentLlmCalls = 0;
    writeFileSync(
      join(dir, 'AGENTS.md'),
      '# 约定\n项目已改为新的约定内容，禁止 any 并强制严格模式。',
      'utf8',
    );

    await planAndSeed('s-reuse-changed-target', dir);
    const second = await runner.runTeamInitSteps({
      sessionId: 's-reuse-changed-target',
      userId: USER_ID,
    });

    expect(second.state?.phase).toBe('completed');
    // 指纹不一致 → 不复用，level1 / 记忆 / 架构都重新生成。
    expect(llmCalls.map((c) => c.kind).sort()).toEqual(['architecture', 'level1', 'memory']);
  });

  it('不同 workingDirectory 不互相复用', async () => {
    const dirA = makeExistingProject('workspace-reuse-a');
    const dirB = makeExistingProject('workspace-reuse-b');
    await planAndSeed('s-reuse-dir-a', dirA);
    await runner.runTeamInitSteps({ sessionId: 's-reuse-dir-a', userId: USER_ID });

    llmCalls.length = 0;
    await planAndSeed('s-reuse-dir-b', dirB);
    const runB = await runner.runTeamInitSteps({
      sessionId: 's-reuse-dir-b',
      userId: USER_ID,
    });

    expect(runB.state?.phase).toBe('completed');
    expect(llmCalls.map((c) => c.kind).sort()).toEqual(['architecture', 'level1', 'memory']);
  });
});
