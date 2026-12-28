/**
 * 执行型需求轻量直达路径 + 规划阶段断点续用回归。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as StoreModule from '../../handoff/store/handoff-store.js';
import type * as ArtifactChainModule from '../../handoff/runner/artifact-chain.js';
import { PlanningFailure } from '../../handoff/capability/planning-failure.js';
import { buildExecutionFastPathArtifacts } from '../../handoff/runner/execution-fast-path-artifacts.js';
import {
  checkPlanTaskParallelAlignment,
  validatePlanOutput,
  validateSpecOutput,
  validateTasksOutput,
} from '../../handoff/capability/planning-validation.js';
import { parseAllTasks, validateParsedTasks } from '../../handoff/capability/dispatch-package.js';
import { isRecoverableFailedHandoffReason } from '../../handoff/store/handoff-store.js';
import { validateExecutionGoalConservation } from '../../handoff/capability/goal-conservation.js';
import {
  PLAN_SYSTEM_INSTRUCTION,
  TASKS_SYSTEM_INSTRUCTION,
} from '../../team-phase-c-content/plan-template.js';
import { SPEC_TEMPLATE_SYSTEM_INSTRUCTION } from '../../team-phase-c-content/spec-template.js';

let dbModule: typeof DbModule;
let store: typeof StoreModule;
let artifactChain: typeof ArtifactChainModule;

const USER_ID = 'u-fast-path';
const SESSION_ID = 's-fast-path-pm1';
const FROM_SESSION_ID = 's-fast-path-reception';

function seedUserAndSessions(): void {
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'fast-path@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'reception', '{}')`,
    [FROM_SESSION_ID, USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, role_layer) VALUES (?, ?, 'pm1', '{}', 'pm1')`,
    [SESSION_ID, USER_ID],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../handoff/store/handoff-store.js');
  artifactChain = await import('../../handoff/runner/artifact-chain.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM handoff_records', []);
  dbModule.sqliteRun('DELETE FROM artifacts', []);
  dbModule.sqliteRun('DELETE FROM message_v2', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUserAndSessions();
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('执行型需求轻量直达路径', () => {
  it('确定性模板生成的 spec/plan/tasks 满足当前 Planning Contract', () => {
    const bundle = buildExecutionFastPathArtifacts({
      sourceIntent: '本地docker部署',
      rewrittenIntent: '在本地用 docker compose 部署服务',
    });
    expect(validateSpecOutput(bundle.spec)).toEqual({ ok: true, failed: [] });
    expect(validatePlanOutput(bundle.plan)).toEqual({ ok: true, failed: [] });
    expect(validateTasksOutput(bundle.tasks)).toEqual({ ok: true, failed: [] });
    const tasks = parseAllTasks(bundle.tasks);
    expect(tasks).toHaveLength(1);
    expect(validateParsedTasks(tasks)).toEqual([]);
    expect(
      checkPlanTaskParallelAlignment({ planContent: bundle.plan, tasksContent: bundle.tasks }),
    ).toBeNull();
  });

  it('runArtifactChain(executionFastPath) 不调用规划 LLM 并产出可派发产物', async () => {
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: '本地docker部署', executionFastPath: true },
    });
    const callLlm = vi.fn(async () => {
      throw new Error('轻量路径不应调用规划 LLM');
    });
    const result = await artifactChain.runArtifactChain({
      userId: USER_ID,
      sessionId: SESSION_ID,
      handoff,
      sourceIntent: '本地docker部署',
      rewrittenIntent: '在本地用 docker compose 部署服务',
      teamWorkspaceId: null,
      callLlm,
      executionFastPath: true,
    });
    expect(callLlm).not.toHaveBeenCalled();

    const specRow = dbModule.sqliteGet<{ content: string }>(
      'SELECT content FROM artifacts WHERE id = ?',
      [result.specArtifactId],
    );
    const planRow = dbModule.sqliteGet<{ content: string }>(
      'SELECT content FROM artifacts WHERE id = ?',
      [result.planArtifactId],
    );
    const tasksRow = dbModule.sqliteGet<{ content: string }>(
      'SELECT content FROM artifacts WHERE id = ?',
      [result.tasksArtifactId],
    );
    expect(validateSpecOutput(specRow?.content ?? '').ok).toBe(true);
    expect(validatePlanOutput(planRow?.content ?? '').ok).toBe(true);
    expect(validateTasksOutput(tasksRow?.content ?? '').ok).toBe(true);
    const handoffRow = dbModule.sqliteGet<{ result_json: string | null }>(
      'SELECT result_json FROM handoff_records WHERE id = ?',
      [handoff.id],
    );
    const resultJson = JSON.parse(handoffRow?.result_json ?? '{}') as Record<string, unknown>;
    expect(resultJson['fastPath']).toBe(true);
    expect(resultJson['tasksArtifactId']).toBe(result.tasksArtifactId);
  });

  it('中断后重试同一 handoff 复用已完成的 spec/plan，只重试失败阶段', async () => {
    const bundle = buildExecutionFastPathArtifacts({
      sourceIntent: '本地docker部署',
      rewrittenIntent: '在本地用 docker compose 部署服务',
    });
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: '本地docker部署' },
    });

    let firstRunCalls = 0;
    await expect(
      artifactChain.runArtifactChain({
        userId: USER_ID,
        sessionId: SESSION_ID,
        handoff,
        sourceIntent: '本地docker部署',
        rewrittenIntent: '在本地用 docker compose 部署服务',
        teamWorkspaceId: null,
        callLlm: async () => {
          firstRunCalls += 1;
          if (firstRunCalls === 1) return bundle.spec;
          throw new PlanningFailure('simulated interruption during plan');
        },
      }),
    ).rejects.toThrow('simulated interruption');

    const afterFailRow = dbModule.sqliteGet<{ result_json: string | null }>(
      'SELECT result_json FROM handoff_records WHERE id = ?',
      [handoff.id],
    );
    const partial = JSON.parse(afterFailRow?.result_json ?? '{}') as {
      partialArtifacts?: { specArtifactId?: string };
    };
    const persistedSpecId = partial.partialArtifacts?.specArtifactId;
    expect(persistedSpecId).toBeTruthy();

    const reloaded = store.getHandoff({ userId: USER_ID, handoffId: handoff.id });
    if (!reloaded) throw new Error('handoff should exist after interruption');
    // 模拟失败重试后重新创建 PM1 会话：stage 复用仍按同一 handoff 的 partialArtifacts 生效
    const retrySessionId = 's-fast-path-pm1-retry';
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, role_layer) VALUES (?, ?, 'pm1-retry', '{}', 'pm1')`,
      [retrySessionId, USER_ID],
    );
    const secondRunCalls: string[] = [];
    const result = await artifactChain.runArtifactChain({
      userId: USER_ID,
      sessionId: retrySessionId,
      handoff: reloaded,
      sourceIntent: '本地docker部署',
      rewrittenIntent: '在本地用 docker compose 部署服务',
      teamWorkspaceId: null,
      callLlm: async (systemPrompt) => {
        if (systemPrompt.includes('## 实施计划')) {
          secondRunCalls.push('plan');
          return bundle.plan;
        }
        secondRunCalls.push('other');
        return bundle.tasks;
      },
    });
    expect(secondRunCalls).not.toContain('spec');
    expect(secondRunCalls.filter((item) => item === 'other').length).toBeGreaterThan(0);
    // 新会话重建 spec 产物，内容与中断前一致
    expect(result.specArtifactId).not.toBe(persistedSpecId);
    const specRow = dbModule.sqliteGet<{ content: string; session_id: string }>(
      'SELECT content, session_id FROM artifacts WHERE id = ?',
      [result.specArtifactId],
    );
    expect(specRow?.session_id).toBe(retrySessionId);
    expect(validateSpecOutput(specRow?.content ?? '').ok).toBe(true);
    const tasksRow = dbModule.sqliteGet<{ content: string }>(
      'SELECT content FROM artifacts WHERE id = ?',
      [result.tasksArtifactId],
    );
    expect(validateTasksOutput(tasksRow?.content ?? '').ok).toBe(true);
  });

  it('规划校验失败归类为可恢复失败（支持只重试失败阶段）', async () => {
    const bundle = buildExecutionFastPathArtifacts({
      sourceIntent: '本地docker部署',
      rewrittenIntent: '在本地用 docker compose 部署服务',
    });
    const invalidTasks = `${bundle.tasks.replace('**检查点**：用户请求的操作已执行并完成结果验证。', '')}`;
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
      payload: { sourceIntent: '本地docker部署' },
    });
    let error: unknown;
    let callIndex = 0;
    try {
      await artifactChain.runArtifactChain({
        userId: USER_ID,
        sessionId: SESSION_ID,
        handoff,
        sourceIntent: '本地docker部署',
        rewrittenIntent: '在本地用 docker compose 部署服务',
        teamWorkspaceId: null,
        callLlm: async () => {
          callIndex += 1;
          if (callIndex === 1) return bundle.spec;
          if (callIndex === 2) return bundle.plan;
          return invalidTasks;
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(PlanningFailure);
    const reason = error instanceof Error ? error.message : String(error);
    expect(reason).toContain('规划校验失败');
    expect(reason).not.toContain('需要用户介入');
    expect(isRecoverableFailedHandoffReason(reason)).toBe(true);
  });

  it('目标守恒门禁拦截只有文档/取证/核对类任务的执行型需求', () => {
    const docOnlyTasks = `# 任务清单：部署
## Phase 1: 文档
- [ ] T001 [KIND:docs] [SURFACE:cross-cutting] [docs/deployment.md] 更新部署文档 - 文档已补齐
**文件**：
- Modify: \`docs/deployment.md\`
**验收**：文档存在
**依赖**：无
**验证**：检查文件
- [ ] T002 [KIND:verify] [SURFACE:workflow] [docs/verification/matrix.md] 补齐部署验收矩阵与取证归档 - 证据已归档
**文件**：
- Modify: \`docs/verification/matrix.md\`
**验收**：验收矩阵已更新
**依赖**：无
**验证**：检查文件
**检查点**：文档完成。`;
    const blocked = validateExecutionGoalConservation({
      sourceIntent: '本地docker部署',
      tasksContent: docOnlyTasks,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toContain('缺少直接执行');

    const executableTasks = `# 任务清单：部署
## Phase 1: 执行
- [ ] T001 [DEPS:无] [KIND:build] [SURFACE:cross-cutting] [docker-compose.yml] 执行 docker compose up -d 部署服务并验证结果 - 容器运行且健康检查通过
**文件**：
- Modify: \`docker-compose.yml\`
**验收**：容器 running/healthy
**依赖**：无
**验证**：检查退出码与健康接口
**检查点**：部署完成。`;
    expect(
      validateExecutionGoalConservation({
        sourceIntent: '本地docker部署',
        tasksContent: executableTasks,
      }).ok,
    ).toBe(true);
    // 非执行型原始意图不受此门禁限制
    expect(
      validateExecutionGoalConservation({
        sourceIntent: '实现登录功能',
        tasksContent: docOnlyTasks,
      }).ok,
    ).toBe(true);
    // 执行型轻量路径模板自身必须通过门禁
    const bundle = buildExecutionFastPathArtifacts({
      sourceIntent: '本地docker部署',
      rewrittenIntent: '在本地用 docker compose 部署服务',
    });
    expect(
      validateExecutionGoalConservation({
        sourceIntent: '本地docker部署',
        tasksContent: bundle.tasks,
      }).ok,
    ).toBe(true);
  });

  it('PM1 提示词明确目标守恒与历史任务线隔离约束', () => {
    for (const prompt of [
      SPEC_TEMPLATE_SYSTEM_INSTRUCTION,
      PLAN_SYSTEM_INSTRUCTION,
      TASKS_SYSTEM_INSTRUCTION,
    ]) {
      expect(prompt).toContain('目标守恒');
      expect(prompt).toContain('不得');
      expect(prompt).toContain('历史');
    }
    expect(TASKS_SYSTEM_INSTRUCTION).toContain('直接执行');
  });
});
