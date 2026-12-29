/**
 * /converge 一致性评估：偏差追加为 `.agentdocs/tasks.md` 新任务。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as TeamConvergeModule from '../../team/team-converge.js';
import { parseAllTasks, validateParsedTasks } from '../../handoff/capability/dispatch-package.js';
import { validateTasksOutput } from '../../handoff/capability/planning-validation.js';

let db: typeof DbModule;
let converge: typeof TeamConvergeModule;

const USER_ID = 'u-converge-append';
const SESSION_ID = 's-converge-append';
const TEAM_WORKSPACE_ID = 'tw-converge-append';
let workspaceRoot = '';

const EXISTING_TASKS = [
  '# 任务清单',
  '',
  '- [ ] T001 [KIND:build] [SURFACE:backend] [src/existing.ts] 实现已有任务 - 可运行',
  '  **文件**：',
  '  - Modify: `src/existing.ts`',
  '  **验收**：已有任务可运行',
  '  **依赖**：无',
  '  **验证**：执行现有测试',
  '',
  '**检查点**：已有任务可验证',
].join('\n');

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  converge = await import('../../team/team-converge.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM artifacts');
  db.sqliteRun('DELETE FROM sessions');
  db.sqliteRun('DELETE FROM users');
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, 'converge@test', 'x')", [
    USER_ID,
  ]);
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  workspaceRoot = mkdtempSync(join(tmpdir(), 'oaw-converge-append-'));
  mkdirSync(join(workspaceRoot, '.agentdocs'), { recursive: true });
  writeFileSync(
    join(workspaceRoot, '.agentdocs', 'spec.md'),
    [
      '# 功能规格：登录',
      '',
      '### 用户故事 1 — 用户登录接口（优先级：P1）',
      '',
      '**验收场景**：',
      '1. **给定** 用户已注册，**当** 提交正确凭据，**则** 返回登录成功',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(workspaceRoot, '.agentdocs', 'plan.md'),
    [
      '# 实施计划：登录',
      '',
      '## 项目结构',
      '',
      '```text',
      'services/agent-gateway/src/',
      '├── missing-converge-file.ts',
      '```',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(join(workspaceRoot, '.agentdocs', 'tasks.md'), EXISTING_TASKS, 'utf8');
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'reception', ?, 'reception')`,
    [
      SESSION_ID,
      USER_ID,
      JSON.stringify({ workingDirectory: workspaceRoot, teamWorkspaceId: TEAM_WORKSPACE_ID }),
    ],
  );
  db.sqliteRun(
    `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase, team_workspace_id)
     VALUES ('art-tasks-converge', ?, ?, 'markdown', 'tasks', ?, 1, 'tasks', ?)`,
    [SESSION_ID, USER_ID, EXISTING_TASKS, TEAM_WORKSPACE_ID],
  );
});

describe('executeConverge 追加后续任务', () => {
  it('把 spec / plan 偏差追加为合法任务块，重复执行不重复追加', async () => {
    const result = await converge.executeConverge({
      userId: USER_ID,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      sessionId: SESSION_ID,
      workspaceRoot,
    });

    expect(result.deviations.map((deviation) => deviation.type).sort()).toEqual([
      'plan_not_executed',
      'spec_not_implemented',
      'task_not_completed',
    ]);
    expect(result.appendedTasks).toHaveLength(2);
    expect(result.appendedTasks?.map((task) => task.taskId)).toEqual(['T002', 'T003']);
    expect(result.report).toContain('自动追加任务');

    const tasksContent = readFileSync(join(workspaceRoot, '.agentdocs', 'tasks.md'), 'utf8');
    const parsed = parseAllTasks(tasksContent);
    expect(parsed.map((task) => task.taskId)).toEqual(['T001', 'T002', 'T003']);
    expect(validateParsedTasks(parsed)).toEqual([]);
    expect(validateTasksOutput(tasksContent).ok).toBe(true);
    expect(tasksContent).toContain('用户登录接口');
    expect(tasksContent).toContain('services/agent-gateway/src/missing-converge-file.ts');
    const artifactRow = db.sqliteGet<{ content: string }>(
      'SELECT content FROM artifacts WHERE id = ?',
      ['art-tasks-converge'],
    );
    expect(artifactRow?.content).toBe(tasksContent);

    const second = await converge.executeConverge({
      userId: USER_ID,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      sessionId: SESSION_ID,
      workspaceRoot,
    });
    expect(second.appendedTasks).toBeUndefined();
    expect(
      parseAllTasks(readFileSync(join(workspaceRoot, '.agentdocs', 'tasks.md'), 'utf8')),
    ).toHaveLength(3);
  });

  it('appendTasks=false 时只评估不写 tasks.md', async () => {
    const result = await converge.executeConverge({
      userId: USER_ID,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      sessionId: SESSION_ID,
      workspaceRoot,
      appendTasks: false,
    });

    expect(result.deviations.length).toBeGreaterThan(0);
    expect(result.appendedTasks).toBeUndefined();
    expect(readFileSync(join(workspaceRoot, '.agentdocs', 'tasks.md'), 'utf8')).toBe(
      EXISTING_TASKS,
    );
    expect(
      db.sqliteGet<{ content: string }>('SELECT content FROM artifacts WHERE id = ?', [
        'art-tasks-converge',
      ])?.content,
    ).toBe(EXISTING_TASKS);
  });
});
