import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as PlannerModule from '../../team/init/team-init-planner.js';
import type * as StoreModule from '../../team/init/team-init-store.js';
import type * as RunnerModule from '../../team/init/team-init-runner.js';
import type * as AutorunModule from '../../team/init/team-init-autorun.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';

// 无 LLM：understand-architecture 走启发式兜底。
vi.mock('../../provider/auxiliary-llm-config.js', () => ({
  resolveAuxiliaryLlmConfig: async () => null,
  resolveAuxiliaryLlmConfigCandidates: async () => [],
}));

let dbModule: typeof DbModule;
let planner: typeof PlannerModule;
let store: typeof StoreModule;
let runner: typeof RunnerModule;
let autorun: typeof AutorunModule;

const USER_ID = 'u-team-init';
const TEAM_WORKSPACE_ID = 'tw-team-init';

let workspaceRoots: string[] = [];

interface MemoryKnowledgeRow {
  key: string;
  value: string;
  source: string;
  priority: number;
  workspace_root: string | null;
  team_workspace_id: string | null;
  role_layers_json: string | null;
}

function seedUser(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
}

function seedSessionWithMetadata(sessionId: string, metadata: Record<string, unknown>): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, state_status, role_layer)
     VALUES (?, ?, 'team-session', ?, 'idle', 'reception')`,
    [sessionId, USER_ID, JSON.stringify(metadata)],
  );
}

function getTeamInitKnowledge(key: string): MemoryKnowledgeRow | undefined {
  return dbModule.sqliteGet<MemoryKnowledgeRow>(
    `SELECT key, value, source, priority, workspace_root, team_workspace_id, role_layers_json
       FROM memories
      WHERE user_id = ? AND type = 'project_context' AND key = ? AND enabled = 1
      LIMIT 1`,
    [USER_ID, key],
  );
}

interface TeamInitProposalRow {
  id: string;
  origin: string;
  status: string;
  payload_json: string;
  scope_type: string;
  scope_id: string;
}

/**
 * 261101：团队初始化是自动 / 后台路径，只产生待确认提议，不再直接落库。这里按 key
 * 读最近一条 `team_init` 提议（payload_json 里含 key）。
 */
function getTeamInitProposal(key: string): TeamInitProposalRow | undefined {
  return dbModule.sqliteGet<TeamInitProposalRow>(
    `SELECT id, origin, status, payload_json, scope_type, scope_id
       FROM memory_proposals
      WHERE user_id = ? AND origin = 'team_init' AND status = 'pending'
        AND payload_json LIKE ?
      ORDER BY created_at DESC LIMIT 1`,
    [USER_ID, `%"key":"${key}"%`],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  // 测试环境未设置 WORKSPACE_ROOTS / WORKSPACE_ROOT，access 非受限，
  // validateWorkspacePath 直接返回 resolve 后路径，临时目录可直接使用。
  const root = mkdtempSync(join(tmpdir(), 'openawork-team-init-'));
  workspaceRoots = [root];

  planner = await import('../../team/init/team-init-planner.js');
  store = await import('../../team/init/team-init-store.js');
  runner = await import('../../team/init/team-init-runner.js');
  autorun = await import('../../team/init/team-init-autorun.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM memory_revisions', []);
  dbModule.sqliteRun('DELETE FROM memory_proposals', []);
  dbModule.sqliteRun('DELETE FROM memories', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser();
});

afterAll(async () => {
  await dbModule.closeDb();
  for (const root of workspaceRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('planTeamInit', () => {
  it('空目录且无目标时延迟工具绑定与项目记忆初始化', async () => {
    const emptyDir = join(workspaceRoots[0]!, 'empty-project');
    mkdirSync(emptyDir, { recursive: true });

    const state = await planner.planTeamInit({
      workingRoot: emptyDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });

    expect(state.projectKind).toBe('empty');
    // 空项目无目标时仍会提议初始化 Git 仓库（仅此一项待确认）。
    expect(state.phase).toBe('proposed');
    expect(state.steps.find((s) => s.key === 'init-git-repo')?.status).toBe('proposed');
    const scan = state.steps.find((s) => s.key === 'scan-shared-record');
    expect(scan?.status).toBe('done');
    expect(state.steps.find((s) => s.key === 'understand-architecture')?.status).toBe(
      'not_applicable',
    );
    expect(state.steps.find((s) => s.key === 'scaffold-memory')?.status).toBe('not_applicable');
    expect(state.steps.find((s) => s.key === 'bind-tools-per-layer')?.status).toBe(
      'not_applicable',
    );
    expect(state.steps.find((s) => s.key === 'scaffold-memory')?.description).toContain(
      '收到首个需求后',
    );
  });

  it('空目录带首个目标时仅启用项目记忆骨架，工具绑定始终自动完成', async () => {
    const emptyDir = join(workspaceRoots[0]!, 'empty-project-with-goal');
    mkdirSync(emptyDir, { recursive: true });

    const state = await planner.planTeamInit({
      workingRoot: emptyDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
      initialGoal: '创建一个 React 看板应用',
    });

    expect(state.projectKind).toBe('empty');
    expect(state.phase).toBe('proposed');
    expect(state.steps.find((s) => s.key === 'bind-tools-per-layer')?.status).toBe(
      'not_applicable',
    );
    expect(state.steps.find((s) => s.key === 'bind-tools-per-layer')?.requiresConfirm).toBe(false);
    expect(state.steps.find((s) => s.key === 'scaffold-memory')?.status).toBe('proposed');
  });

  it('无可用工作目录时判定 unknown，并且不触发项目化初始化步骤', async () => {
    const state = await planner.planTeamInit({
      workingRoot: null,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });

    expect(state.projectKind).toBe('unknown');
    expect(state.phase).toBe('completed');
    expect(state.steps.find((s) => s.key === 'read-project-level1')?.status).toBe('not_applicable');
    expect(state.steps.find((s) => s.key === 'bind-tools-per-layer')?.status).toBe(
      'not_applicable',
    );
    expect(state.steps.find((s) => s.key === 'scaffold-memory')?.status).toBe('not_applicable');
  });

  it('含 package.json 的目录判定为 existing，理解架构步骤可执行', async () => {
    const existingDir = join(workspaceRoots[0]!, 'existing-project');
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(join(existingDir, 'package.json'), '{"name":"demo"}', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: existingDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });

    expect(state.projectKind).toBe('existing');
    expect(state.steps.find((s) => s.key === 'understand-architecture')?.status).toBe('proposed');
    expect(state.steps.find((s) => s.key === 'scaffold-memory')?.status).toBe('not_applicable');
    expect(state.steps.find((s) => s.key === 'init-git-repo')?.status).toBe('proposed');
    expect(state.steps.find((s) => s.key === 'init-git-repo')?.usesLlm).toBe(false);
  });

  it('工作目录已是 Git 仓库时 init-git-repo 标记 not_applicable 并记录仓库根', async () => {
    const repoDir = join(workspaceRoots[0]!, 'existing-git-repo');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(repoDir, 'package.json'), '{"name":"demo"}', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: repoDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });

    const step = state.steps.find((s) => s.key === 'init-git-repo');
    expect(step?.status).toBe('not_applicable');
    expect(step?.result?.['alreadyRepo']).toBe(true);
    expect(step?.result?.['repoRoot']).toBe(realpathSync(repoDir));
  });

  it('空/损坏的 .git 目录不被视为已有仓库，仍提议初始化', async () => {
    const brokenDir = join(workspaceRoots[0]!, 'broken-git-dir');
    mkdirSync(join(brokenDir, '.git'), { recursive: true });
    writeFileSync(join(brokenDir, 'package.json'), '{"name":"demo"}', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: brokenDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });

    expect(state.steps.find((s) => s.key === 'init-git-repo')?.status).toBe('proposed');
  });

  it('工作目录位于上级 Git 仓库内时不提议嵌套初始化', async () => {
    const parentRepo = join(workspaceRoots[0]!, 'parent-git-repo');
    const nestedDir = join(parentRepo, 'packages', 'app');
    mkdirSync(join(parentRepo, '.git'), { recursive: true });
    writeFileSync(join(parentRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, 'package.json'), '{"name":"nested"}', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: nestedDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });

    const step = state.steps.find((s) => s.key === 'init-git-repo');
    expect(step?.status).toBe('not_applicable');
    expect(step?.result?.['alreadyRepo']).toBe(true);
    expect(step?.result?.['repoRoot']).toBe(realpathSync(parentRepo));
  });

  it.skipIf(process.platform === 'win32')(
    '工作目录是指向已有仓库子目录的符号链接时按真实路径识别仓库',
    async () => {
      const parentRepo = join(workspaceRoots[0]!, 'symlink-planner-parent');
      const realApp = join(parentRepo, 'packages', 'app');
      mkdirSync(join(parentRepo, '.git'), { recursive: true });
      writeFileSync(join(parentRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      mkdirSync(realApp, { recursive: true });
      writeFileSync(join(realApp, 'package.json'), '{"name":"app"}', 'utf8');
      const linkPath = join(workspaceRoots[0]!, 'symlink-planner-link');
      symlinkSync(realApp, linkPath, 'dir');

      const state = await planner.planTeamInit({
        workingRoot: linkPath,
        teamWorkspaceId: TEAM_WORKSPACE_ID,
        userId: USER_ID,
      });

      const step = state.steps.find((s) => s.key === 'init-git-repo');
      expect(step?.status).toBe('not_applicable');
      expect(step?.result?.['alreadyRepo']).toBe(true);
      expect(step?.result?.['repoRoot']).toBe(realpathSync(parentRepo));
    },
  );
});

describe('team-init-store + runner', () => {
  it('确认执行 read-project-level1 后回写 result 并推进 phase', async () => {
    const existingDir = join(workspaceRoots[0]!, 'proj-level1');
    mkdirSync(join(existingDir, 'src'), { recursive: true });
    writeFileSync(join(existingDir, 'package.json'), '{"name":"demo"}', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: existingDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-1', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: existingDir,
      teamInit: state,
    });

    const result = await runner.runTeamInitStep({
      sessionId: 's-init-1',
      userId: USER_ID,
      stepKey: 'read-project-level1',
    });

    expect(result.ok).toBe(true);
    const step = result.state?.steps.find((s) => s.key === 'read-project-level1');
    expect(step?.status).toBe('done');
    expect((step?.result?.['directories'] as string[]) ?? []).toContain('src');
  });

  it('understand-architecture 启发式摘要只产生待确认提议（不直接落库）', async () => {
    const existingDir = join(workspaceRoots[0]!, 'proj-architecture-knowledge');
    mkdirSync(join(existingDir, 'src'), { recursive: true });
    writeFileSync(join(existingDir, 'package.json'), '{"name":"demo"}', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: existingDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-architecture-knowledge', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: existingDir,
      teamInit: state,
    });

    const result = await runner.runTeamInitStep({
      sessionId: 's-init-architecture-knowledge',
      userId: USER_ID,
      stepKey: 'understand-architecture',
    });

    expect(result.ok).toBe(true);
    expect(result.state?.bindings.architectureSummary).toContain('项目顶层目录');
    // 正式记忆未写入，只产生一条 team_init 待确认提议。
    expect(getTeamInitKnowledge('team-init:architecture-summary')).toBeUndefined();
    const proposal = getTeamInitProposal('team-init:architecture-summary');
    expect(proposal?.origin).toBe('team_init');
    expect(proposal?.status).toBe('pending');
    expect(proposal?.scope_type).toBe('team');
    expect(proposal?.scope_id).toBe(TEAM_WORKSPACE_ID);
    const payload = JSON.parse(proposal!.payload_json) as {
      value: string;
      priority: number;
      teamWorkspaceId: string;
      workspaceRoot: string;
    };
    expect(payload.value).toContain('项目顶层目录');
    expect(payload.priority).toBe(80);
    expect(payload.teamWorkspaceId).toBe(TEAM_WORKSPACE_ID);
    expect(payload.workspaceRoot).toBe(existingDir);
  });

  it('read-project-level1 落库精简证据，后续步骤复用证据避免重复扫描', async () => {
    const existingDir = join(workspaceRoots[0]!, 'proj-evidence-reuse');
    mkdirSync(join(existingDir, 'src'), { recursive: true });
    writeFileSync(
      join(existingDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { react: '^19.0.0' } }),
      'utf8',
    );
    writeFileSync(join(existingDir, 'README.md'), '# Demo 项目\n这是一个演示项目。', 'utf8');
    writeFileSync(join(existingDir, 'AGENTS.md'), '# 约定\n禁止使用 any。', 'utf8');
    writeFileSync(join(existingDir, 'src', 'index.ts'), 'export const a = 1;', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: existingDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-evidence-reuse', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: existingDir,
      teamInit: state,
    });

    const level1 = await runner.runTeamInitStep({
      sessionId: 's-init-evidence-reuse',
      userId: USER_ID,
      stepKey: 'read-project-level1',
    });
    expect(level1.ok).toBe(true);
    const level1Result =
      level1.state?.steps.find((s) => s.key === 'read-project-level1')?.result ?? {};
    // 既有字段保持兼容。
    expect(level1Result['directories']).toContain('src');
    expect(level1Result['files']).toContain('package.json');
    expect(level1Result['detectedManifests']).toContain('package.json');
    // 新增精简证据（控制体积）。
    const manifests =
      (level1Result['manifests'] as Array<{ label: string; excerpt: string }>) ?? [];
    expect(manifests.some((m) => m.label === 'package.json' && m.excerpt.includes('react'))).toBe(
      true,
    );
    expect(String(level1Result['readme'] ?? '')).toContain('Demo 项目');
    const memorySources =
      (level1Result['memorySources'] as Array<{ label: string; excerpt: string }>) ?? [];
    expect(
      memorySources.some((m) => m.label === 'AGENTS.md' && m.excerpt.includes('禁止使用 any')),
    ).toBe(true);
    expect(level1Result['totalFilesScanned']).toBeGreaterThan(0);

    const nodeFs = await import('node:fs');
    const readdirSpy = vi.spyOn(nodeFs.promises, 'readdir');
    const readFileSpy = vi.spyOn(nodeFs.promises, 'readFile');
    try {
      const understand = await runner.runTeamInitStep({
        sessionId: 's-init-evidence-reuse',
        userId: USER_ID,
        stepKey: 'understand-architecture',
      });
      expect(understand.ok).toBe(true);
      const understandStep = understand.state?.steps.find(
        (s) => s.key === 'understand-architecture',
      );
      expect(understandStep?.result?.['evidenceSource']).toBe('level1-result');
      expect(String(understandStep?.result?.['summary'] ?? '')).toContain('package.json');
      expect(readdirSpy).not.toHaveBeenCalled();
      expect(readFileSpy).not.toHaveBeenCalled();

      const memory = await runner.runTeamInitStep({
        sessionId: 's-init-evidence-reuse',
        userId: USER_ID,
        stepKey: 'extract-project-memory',
      });
      expect(memory.ok).toBe(true);
      const memoryStep = memory.state?.steps.find((s) => s.key === 'extract-project-memory');
      expect(memoryStep?.result?.['evidenceSource']).toBe('level1-result');
      const excerpts =
        (memoryStep?.result?.['excerpts'] as Array<{ label: string; excerpt: string }>) ?? [];
      expect(excerpts.some((e) => e.label === 'AGENTS.md')).toBe(true);
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(memory.state?.bindings.projectMemoryDigest).toContain('禁止使用 any');
    } finally {
      readdirSpy.mockRestore();
      readFileSpy.mockRestore();
    }
  });

  it('scaffold-memory 在已有 level1 结果时复用目录与 README 证据', async () => {
    const emptyDir = join(workspaceRoots[0]!, 'proj-scaffold-reuse');
    mkdirSync(emptyDir, { recursive: true });
    const planned = await planner.planTeamInit({
      workingRoot: emptyDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
      initialGoal: '创建一个 React 看板应用',
    });
    const stateWithLevel1 = {
      ...planned,
      phase: 'in_progress' as const,
      steps: planned.steps.map((step) =>
        step.key === 'read-project-level1'
          ? {
              ...step,
              status: 'done' as const,
              result: {
                directories: ['src'],
                files: ['README.md'],
                readme: '# Seed README\n已有种子说明',
                manifests: [],
                memorySources: [],
                subtree: [],
                languageHistogram: [],
                evidenceVersion: 1,
                totalFilesScanned: 0,
              },
            }
          : step,
      ),
    };
    seedSessionWithMetadata('s-init-scaffold-reuse', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: emptyDir,
      teamInit: stateWithLevel1,
    });

    const nodeFs = await import('node:fs');
    const readdirSpy = vi.spyOn(nodeFs.promises, 'readdir');
    const readFileSpy = vi.spyOn(nodeFs.promises, 'readFile');
    try {
      const result = await runner.runTeamInitStep({
        sessionId: 's-init-scaffold-reuse',
        userId: USER_ID,
        stepKey: 'scaffold-memory',
        taskGoal: '创建一个 React 看板应用',
      });
      expect(result.ok).toBe(true);
      const step = result.state?.steps.find((s) => s.key === 'scaffold-memory');
      expect(step?.result?.['evidenceSource']).toBe('level1-result');
      expect(readdirSpy).not.toHaveBeenCalled();
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      readdirSpy.mockRestore();
      readFileSpy.mockRestore();
    }
  });

  it('并发确认同一步骤时只执行一次（in-flight 守卫，防重复 LLM / 写入）', async () => {
    const existingDir = join(workspaceRoots[0]!, 'proj-concurrent');
    mkdirSync(join(existingDir, 'src'), { recursive: true });
    writeFileSync(join(existingDir, 'package.json'), '{"name":"demo"}', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: existingDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-concurrent', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: existingDir,
      teamInit: state,
    });

    // Two confirms for the SAME step land before the first settles (double-click
    // / client retry). The in-flight guard must let exactly one execute and make
    // the other a no-op (`step-already-running`) instead of re-running the step.
    const [first, second] = await Promise.all([
      runner.runTeamInitStep({
        sessionId: 's-init-concurrent',
        userId: USER_ID,
        stepKey: 'read-project-level1',
      }),
      runner.runTeamInitStep({
        sessionId: 's-init-concurrent',
        userId: USER_ID,
        stepKey: 'read-project-level1',
      }),
    ]);

    const oks = [first, second].filter((r) => r.ok);
    const rejected = [first, second].filter((r) => !r.ok);
    expect(oks).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBe('step-already-running');

    // After the guard releases, a subsequent confirm short-circuits on `done`.
    const third = await runner.runTeamInitStep({
      sessionId: 's-init-concurrent',
      userId: USER_ID,
      stepKey: 'read-project-level1',
    });
    expect(third.ok).toBe(true);
    expect(third.state?.steps.find((s) => s.key === 'read-project-level1')?.status).toBe('done');
  });

  it('bind-tools-per-layer 把绑定同步进 teamDefinition.memberSlots', async () => {
    const existingDir = join(workspaceRoots[0]!, 'proj-bind');
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(join(existingDir, 'package.json'), '{"name":"demo"}', 'utf8');

    const state = await planner.planTeamInit({
      workingRoot: existingDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-bind', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: existingDir,
      teamInit: state,
      teamDefinition: {
        version: 2,
        source: { kind: 'blank' },
        requiredRoleBindings: [],
        memberSlots: [
          {
            id: 'exec-1',
            layer: 'executor',
            specialty: 'backend',
            displayName: '执行者',
            personaKey: 'default',
            toolsets: ['read'],
            required: true,
          },
        ],
      },
    });

    const result = await runner.runTeamInitStep({
      sessionId: 's-init-bind',
      userId: USER_ID,
      stepKey: 'bind-tools-per-layer',
    });
    expect(result.ok).toBe(true);
    expect(result.state?.bindings.perLayer.executor).toBeDefined();

    const ctx = store.loadTeamInitSessionContext('s-init-bind', USER_ID);
    expect(ctx).not.toBeNull();
  });

  it('旧空项目会话残留 proposed 绑定步骤时，无目标执行不会写入 perLayer 绑定', async () => {
    const emptyDir = join(workspaceRoots[0]!, 'legacy-empty-proposed-bind');
    mkdirSync(emptyDir, { recursive: true });

    const planned = await planner.planTeamInit({
      workingRoot: emptyDir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    const legacyState = {
      ...planned,
      phase: 'proposed' as const,
      steps: planned.steps.map((step) =>
        step.key === 'bind-tools-per-layer'
          ? {
              ...step,
              status: 'proposed' as const,
              requiresConfirm: true,
              usesLlm: true,
            }
          : step,
      ),
    };
    seedSessionWithMetadata('s-init-legacy-empty-bind', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: emptyDir,
      teamInit: legacyState,
      teamDefinition: {
        version: 2,
        source: { kind: 'blank' },
        requiredRoleBindings: [],
        memberSlots: [{ id: 'exec-1', layer: 'executor' }],
      },
    });

    const result = await runner.runTeamInitStep({
      sessionId: 's-init-legacy-empty-bind',
      userId: USER_ID,
      stepKey: 'bind-tools-per-layer',
    });

    expect(result.ok).toBe(true);
    const step = result.state?.steps.find((s) => s.key === 'bind-tools-per-layer');
    expect(step?.status).toBe('done');
    expect(step?.result?.['mode']).toBe('project-context');
    expect(result.state?.bindings.perLayer.executor).toBeDefined();

    const row = dbModule.sqliteGet<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
      ['s-init-legacy-empty-bind', USER_ID],
    );
    const metadata = JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>;
    const teamDefinition = metadata['teamDefinition'] as
      { memberSlots?: Array<{ skillIds?: string[]; mcpServerIds?: string[] }> } | undefined;
    expect(teamDefinition?.memberSlots?.[0]?.skillIds).toEqual([]);
    expect(teamDefinition?.memberSlots?.[0]?.mcpServerIds).toEqual([
      'open_websearch',
      'grep_app',
      'codegraph',
      'lsp',
    ]);
  });

  it('markTeamInitSkipped 把整体 phase 置 skipped', async () => {
    const dir = join(workspaceRoots[0]!, 'proj-skip');
    mkdirSync(dir, { recursive: true });
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-skip', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      teamInit: state,
    });

    const next = store.markTeamInitSkipped('s-init-skip', USER_ID);
    expect(next?.phase).toBe('skipped');
  });

  it('planTeamInit 产物通过 session metadata schema 校验', async () => {
    const dir = join(workspaceRoots[0]!, 'proj-schema');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"demo"}', 'utf8');
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    const { validateSessionMetadataPatch } =
      await import('../../session/session-workspace-metadata.js');
    const result = validateSessionMetadataPatch({ teamInit: state });
    expect(result.success).toBe(true);
  });

  it('init-git-repo 在非仓库项目上初始化仓库、生成 .gitignore 并创建基线提交', async () => {
    const dir = join(workspaceRoots[0]!, 'proj-git-init');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"demo"}', 'utf8');
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-git', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      teamInit: state,
    });

    const result = await runner.runTeamInitStep({
      sessionId: 's-init-git',
      userId: USER_ID,
      stepKey: 'init-git-repo',
    });

    expect(result.ok).toBe(true);
    const step = result.state?.steps.find((s) => s.key === 'init-git-repo');
    expect(step?.status).toBe('done');
    expect(step?.result?.['initialized']).toBe(true);
    expect(step?.result?.['alreadyRepo']).toBe(false);
    expect(step?.result?.['branch']).toBe('main');
    expect(typeof step?.result?.['initialCommit']).toBe('string');
    expect(step?.result?.['gitignoreCreated']).toBe(true);
    expect(existsSync(join(dir, '.git'))).toBe(true);
    expect(existsSync(join(dir, '.gitignore'))).toBe(true);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('node_modules/');
  });

  it('init-git-repo 重复执行时探测到已有仓库并跳过（不覆盖已有 .gitignore）', async () => {
    const dir = join(workspaceRoots[0]!, 'proj-git-idempotent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'README.md'), '# Demo\n', 'utf8');
    writeFileSync(join(dir, '.gitignore'), 'custom-entry\n', 'utf8');
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-git-idempotent', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      teamInit: state,
    });

    const first = await runner.runTeamInitStep({
      sessionId: 's-init-git-idempotent',
      userId: USER_ID,
      stepKey: 'init-git-repo',
    });
    expect(first.ok).toBe(true);
    expect(
      first.state?.steps.find((s) => s.key === 'init-git-repo')?.result?.['gitignoreCreated'],
    ).toBe(false);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('custom-entry\n');

    // 模拟另一会话仍持有 proposed 状态：执行期重新探测仓库，直接短路为 alreadyRepo。
    store.updateTeamInitStep('s-init-git-idempotent', USER_ID, 'init-git-repo', (s) => ({
      ...s,
      status: 'proposed',
      result: null,
      completedAt: null,
    }));
    const second = await runner.runTeamInitStep({
      sessionId: 's-init-git-idempotent',
      userId: USER_ID,
      stepKey: 'init-git-repo',
    });
    expect(second.ok).toBe(true);
    const secondStep = second.state?.steps.find((s) => s.key === 'init-git-repo');
    expect(secondStep?.status).toBe('done');
    expect(secondStep?.result?.['alreadyRepo']).toBe(true);
    expect(secondStep?.result?.['initialized']).toBe(false);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('custom-entry\n');
  });

  it('init-git-repo 在空目录上也创建允许空提交的基线（保证 worktree 可用）', async () => {
    const dir = join(workspaceRoots[0]!, 'proj-git-empty');
    mkdirSync(dir, { recursive: true });
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-init-git-empty', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      teamInit: state,
    });

    const result = await runner.runTeamInitStep({
      sessionId: 's-init-git-empty',
      userId: USER_ID,
      stepKey: 'init-git-repo',
    });

    expect(result.ok).toBe(true);
    const step = result.state?.steps.find((s) => s.key === 'init-git-repo');
    expect(step?.result?.['initialized']).toBe(true);
    expect(step?.result?.['branch']).toBe('main');
    expect(typeof step?.result?.['initialCommit']).toBe('string');
    expect(existsSync(join(dir, '.git'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'init-git-repo 对指向已有仓库子目录的符号链接不创建嵌套仓库',
    async () => {
      const parentRepo = join(workspaceRoots[0]!, 'symlink-exec-parent');
      const realApp = join(parentRepo, 'packages', 'app');
      mkdirSync(parentRepo, { recursive: true });
      execFileSync('git', ['init', '--quiet'], { cwd: parentRepo });
      mkdirSync(realApp, { recursive: true });
      writeFileSync(join(realApp, 'package.json'), '{"name":"app"}', 'utf8');
      const linkPath = join(workspaceRoots[0]!, 'symlink-exec-link');
      symlinkSync(realApp, linkPath, 'dir');

      // 规划器已基于 realpath 识别为已有仓库；这里强制改回 proposed 以覆盖执行期兜底路径。
      const planned = await planner.planTeamInit({
        workingRoot: linkPath,
        teamWorkspaceId: TEAM_WORKSPACE_ID,
        userId: USER_ID,
      });
      const forcedState = {
        ...planned,
        steps: planned.steps.map((step) =>
          step.key === 'init-git-repo'
            ? { ...step, status: 'proposed' as const, result: null, completedAt: null }
            : step,
        ),
      };
      seedSessionWithMetadata('s-init-git-symlink', {
        teamWorkspaceId: TEAM_WORKSPACE_ID,
        workingDirectory: linkPath,
        teamInit: forcedState,
      });

      const result = await runner.runTeamInitStep({
        sessionId: 's-init-git-symlink',
        userId: USER_ID,
        stepKey: 'init-git-repo',
      });

      expect(result.ok).toBe(true);
      const step = result.state?.steps.find((s) => s.key === 'init-git-repo');
      expect(step?.status).toBe('done');
      expect(step?.result?.['alreadyRepo']).toBe(true);
      expect(step?.result?.['initialized']).toBe(false);
      expect(step?.result?.['nestedInRepo']).toBe(true);
      expect(existsSync(join(realApp, '.git'))).toBe(false);
      expect(existsSync(join(linkPath, '.git'))).toBe(false);
    },
  );
});

describe('ensureTeamInitBeforeTask（任务前自动初始化）', () => {
  it('未完成清单 → 自动跑完可自动执行步骤；已有项目的 init-git-repo 需显式确认', async () => {
    const dir = join(workspaceRoots[0]!, 'autorun-existing');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"demo"}', 'utf8');
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-autorun-1', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      teamInit: state,
    });

    const result = await autorun.ensureTeamInitBeforeTask({
      sessionId: 's-autorun-1',
      userId: USER_ID,
    });

    expect(result.ran).toBe(true);
    expect(result.executedSteps).toContain('read-project-level1');
    expect(result.executedSteps).not.toContain('init-git-repo');
    expect(existsSync(join(dir, '.git'))).toBe(false);
    const after = store.loadTeamInitSessionContext('s-autorun-1', USER_ID);
    expect(after?.teamInit?.steps.find((s) => s.key === 'init-git-repo')?.status).toBe('proposed');
    expect(after?.teamInit?.phase).toBe('in_progress');

    // 再次触发 autorun 不会重复写 ack / 执行，返回 manual-confirm-required。
    const second = await autorun.ensureTeamInitBeforeTask({
      sessionId: 's-autorun-1',
      userId: USER_ID,
    });
    expect(second.ran).toBe(false);
    expect(second.reason).toBe('manual-confirm-required');

    // 用户显式确认后才初始化仓库，并把 phase 推进到 completed。
    const confirmed = await runner.runTeamInitStep({
      sessionId: 's-autorun-1',
      userId: USER_ID,
      stepKey: 'init-git-repo',
    });
    expect(confirmed.ok).toBe(true);
    expect(existsSync(join(dir, '.git'))).toBe(true);
    expect(confirmed.state?.phase).toBe('completed');
  });

  it('空项目无目标 → 仅自动初始化 Git 仓库，不激活延迟初始化步骤', async () => {
    const dir = join(workspaceRoots[0]!, 'autorun-empty-no-goal');
    mkdirSync(dir, { recursive: true });
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-autorun-empty-no-goal', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      teamInit: state,
    });

    const result = await autorun.ensureTeamInitBeforeTask({
      sessionId: 's-autorun-empty-no-goal',
      userId: USER_ID,
    });

    expect(result.ran).toBe(true);
    expect(result.executedSteps).toEqual(['init-git-repo']);
    expect(existsSync(join(dir, '.git'))).toBe(true);
    const after = store.loadTeamInitSessionContext('s-autorun-empty-no-goal', USER_ID);
    expect(after?.teamInit?.phase).toBe('completed');
    expect(after?.teamInit?.steps.find((s) => s.key === 'init-git-repo')?.status).toBe('done');
    expect(after?.teamInit?.steps.find((s) => s.key === 'bind-tools-per-layer')?.status).toBe(
      'not_applicable',
    );
    expect(after?.teamInit?.steps.find((s) => s.key === 'scaffold-memory')?.status).toBe(
      'not_applicable',
    );
  });

  it('空项目收到首个目标 → 自动执行记忆骨架，工具绑定保持自动注入', async () => {
    const dir = join(workspaceRoots[0]!, 'autorun-empty-with-goal');
    mkdirSync(dir, { recursive: true });
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-autorun-empty-with-goal', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      teamInit: state,
    });

    const result = await autorun.ensureTeamInitBeforeTask({
      sessionId: 's-autorun-empty-with-goal',
      userId: USER_ID,
      taskGoal: '创建一个 React 看板应用',
    });

    expect(result.ran).toBe(true);
    expect(result.executedSteps).not.toContain('bind-tools-per-layer');
    expect(result.executedSteps).toContain('scaffold-memory');
    expect(result.state?.bindings.perLayer.executor).toBeDefined();
    expect(result.state?.phase).toBe('completed');
    const scaffold = result.state?.steps.find((s) => s.key === 'scaffold-memory');
    expect(scaffold?.status).toBe('done');
    expect(scaffold?.result?.['mode']).toBe('goal-driven');
    expect(scaffold?.result?.['scaffold']).toContain('创建一个 React 看板应用');

    // 261101：自动路径只产生待确认提议，正式记忆未写入。
    expect(getTeamInitKnowledge('team-init:scaffold-memory')).toBeUndefined();
    const proposal = getTeamInitProposal('team-init:scaffold-memory');
    expect(proposal?.origin).toBe('team_init');
    expect(proposal?.status).toBe('pending');
    expect(proposal?.scope_type).toBe('team');
    expect(proposal?.scope_id).toBe(TEAM_WORKSPACE_ID);
    const payload = JSON.parse(proposal!.payload_json) as {
      value: string;
      priority: number;
      teamWorkspaceId: string;
      workspaceRoot: string;
    };
    expect(payload.value).toContain('创建一个 React 看板应用');
    expect(payload.priority).toBe(60);
    expect(payload.teamWorkspaceId).toBe(TEAM_WORKSPACE_ID);
    expect(payload.workspaceRoot).toBe(dir);
  });

  it('已 skipped 的清单 → 不自动跑（尊重用户选择）', async () => {
    const dir = join(workspaceRoots[0]!, 'autorun-skipped');
    mkdirSync(dir, { recursive: true });
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-autorun-skip', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      teamInit: { ...state, phase: 'skipped' },
    });

    const result = await autorun.ensureTeamInitBeforeTask({
      sessionId: 's-autorun-skip',
      userId: USER_ID,
    });
    expect(result.ran).toBe(false);
    expect(result.reason).toBe('skipped');
  });

  it('无初始化清单的会话 → ran=false, reason=no-plan', async () => {
    seedSessionWithMetadata('s-autorun-noplan', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
    });
    const result = await autorun.ensureTeamInitBeforeTask({
      sessionId: 's-autorun-noplan',
      userId: USER_ID,
    });
    expect(result.ran).toBe(false);
    expect(result.reason).toBe('no-plan');
  });

  it('SSH 远端会话跳过自动初始化，不执行本地 fs 扫描', async () => {
    const dir = join(workspaceRoots[0]!, 'autorun-ssh-remote');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"remote-demo"}', 'utf8');
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    seedSessionWithMetadata('s-autorun-ssh', {
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      workingDirectory: dir,
      sshConnectionId: 'ssh-init-conn',
      teamInit: state,
    });

    const result = await autorun.ensureTeamInitBeforeTask({
      sessionId: 's-autorun-ssh',
      userId: USER_ID,
    });

    expect(result.ran).toBe(false);
    expect(result.reason).toBe('ssh-remote-unsupported');
    const after = store.loadTeamInitSessionContext('s-autorun-ssh', USER_ID);
    expect(after?.workspaceRemote).toBe(true);
    expect(after?.teamInit?.steps.find((s) => s.key === 'read-project-level1')?.status).toBe(
      'proposed',
    );
  });
});
