/**
 * 任务完成 → 工作区 `.agentdocs/tasks.md` 勾选同步测试。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as TaskCompletionModule from '../../handoff/runner/workspace-task-completion.js';

let db: typeof DbModule;
let mod: typeof TaskCompletionModule;

const USER_ID = 'u-task-completion';
const ROOT_SESSION_ID = 's-task-root';
const CHILD_SESSION_ID = 's-task-child';
const TASKS_ARTIFACT_ID = 'art-tasks-1';
let workspaceRoot = '';

const TASKS_MARKDOWN = [
  '# 任务清单',
  '',
  '- [ ] T001 [P] 实现登录接口',
  '- [ ] T002 编写登录测试',
  '- [x] T003 已完成任务',
].join('\n');

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  mod = await import('../../handoff/runner/workspace-task-completion.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM artifacts');
  db.sqliteRun('DELETE FROM sessions');
  db.sqliteRun('DELETE FROM users');
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, 'tc@test', 'x')", [
    USER_ID,
  ]);
  if (workspaceRoot) {
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
  workspaceRoot = mkdtempSync(join(tmpdir(), 'oaw-task-completion-'));
  db.sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    ROOT_SESSION_ID,
    USER_ID,
    'root',
    JSON.stringify({ workingDirectory: workspaceRoot }),
  ]);
  db.sqliteRun(
    'INSERT INTO sessions (id, user_id, title, metadata_json, team_parent_session_id) VALUES (?, ?, ?, ?, ?)',
    [CHILD_SESSION_ID, USER_ID, 'child', '{}', ROOT_SESSION_ID],
  );
  db.sqliteRun(
    `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
     VALUES (?, ?, ?, 'markdown', 'tasks', ?, 1, 'tasks')`,
    [TASKS_ARTIFACT_ID, CHILD_SESSION_ID, USER_ID, TASKS_MARKDOWN],
  );
});

describe('markTaskCheckboxCompleted', () => {
  it('勾选指定任务并保留其他行与标记', () => {
    const result = mod.markTaskCheckboxCompleted(TASKS_MARKDOWN, 'T001');
    expect(result.changed).toBe(true);
    expect(result.content).toContain('- [x] T001 [P] 实现登录接口');
    expect(result.content).toContain('- [ ] T002 编写登录测试');
    expect(result.content).toContain('- [x] T003 已完成任务');
  });

  it('已完成任务不重复改写', () => {
    const result = mod.markTaskCheckboxCompleted(TASKS_MARKDOWN, 'T003');
    expect(result).toEqual({ changed: false, content: TASKS_MARKDOWN });
  });

  it('重派时可把已完成勾选重置为待办', () => {
    const result = mod.markTaskCheckboxPending(TASKS_MARKDOWN, 'T003');
    expect(result.changed).toBe(true);
    expect(result.content).toContain('- [ ] T003 已完成任务');
    expect(mod.markTaskCheckboxPending(TASKS_MARKDOWN, 'T002')).toEqual({
      changed: false,
      content: TASKS_MARKDOWN,
    });
  });

  it('不误匹配前缀相同的其他任务编号', () => {
    const content = '- [ ] T0010 另一个任务\n- [ ] T001 目标任务';
    const result = mod.markTaskCheckboxCompleted(content, 'T001');
    expect(result.changed).toBe(true);
    expect(result.content).toContain('- [ ] T0010 另一个任务');
    expect(result.content).toContain('- [x] T001 目标任务');
  });

  it('容忍前导空白与 CRLF 行尾', () => {
    const content = '  - [ ] T009 带缩进任务\r\n- [ ] T010 后续任务\r\n';
    const result = mod.markTaskCheckboxCompleted(content, 'T009');
    expect(result.changed).toBe(true);
    expect(result.content).toContain('  - [x] T009 带缩进任务');
    expect(result.content).toContain('- [ ] T010 后续任务');
  });

  it('空任务编号或不存在任务返回不变', () => {
    expect(mod.markTaskCheckboxCompleted(TASKS_MARKDOWN, '').changed).toBe(false);
    expect(mod.markTaskCheckboxCompleted(TASKS_MARKDOWN, 'T999').changed).toBe(false);
  });
});

describe('markCompletedTaskInWorkspaceTasks', () => {
  it('handoff 完成后同步更新 artifact 与工作区 tasks.md', () => {
    const changed = mod.markCompletedTaskInWorkspaceTasks({
      userId: USER_ID,
      fromSessionId: CHILD_SESSION_ID,
      payload: {
        taskMarkers: { taskId: 'T001' },
        artifactRefs: { tasksId: TASKS_ARTIFACT_ID },
      },
    });

    expect(changed).toBe(true);
    const row = db.sqliteGet<{ content: string }>('SELECT content FROM artifacts WHERE id = ?', [
      TASKS_ARTIFACT_ID,
    ]);
    expect(row?.content).toContain('- [x] T001 [P] 实现登录接口');

    const filePath = join(workspaceRoot, '.agentdocs', 'tasks.md');
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toContain('- [x] T001 [P] 实现登录接口');
    expect(readFileSync(filePath, 'utf8')).toContain('- [ ] T002 编写登录测试');
  });

  it('自动补的评审 / 降级任务不写入任务清单', () => {
    for (const taskId of ['T-REVIEW', 'fallback-dispatch']) {
      expect(
        mod.markCompletedTaskInWorkspaceTasks({
          userId: USER_ID,
          fromSessionId: CHILD_SESSION_ID,
          payload: {
            taskMarkers: { taskId },
            artifactRefs: { tasksId: TASKS_ARTIFACT_ID },
          },
        }),
      ).toBe(false);
    }
    const row = db.sqliteGet<{ content: string }>('SELECT content FROM artifacts WHERE id = ?', [
      TASKS_ARTIFACT_ID,
    ]);
    expect(row?.content).toBe(TASKS_MARKDOWN);
  });

  it('缺少 artifactRefs.tasksId 或任务编号时安全跳过', () => {
    expect(
      mod.markCompletedTaskInWorkspaceTasks({
        userId: USER_ID,
        fromSessionId: CHILD_SESSION_ID,
        payload: { taskMarkers: { taskId: 'T001' } },
      }),
    ).toBe(false);
    expect(
      mod.markCompletedTaskInWorkspaceTasks({
        userId: USER_ID,
        fromSessionId: CHILD_SESSION_ID,
        payload: { artifactRefs: { tasksId: TASKS_ARTIFACT_ID } },
      }),
    ).toBe(false);
  });

  it('非归属用户的 artifact 不得改写', () => {
    const changed = mod.markCompletedTaskInWorkspaceTasks({
      userId: 'other-user',
      fromSessionId: CHILD_SESSION_ID,
      payload: {
        taskMarkers: { taskId: 'T001' },
        artifactRefs: { tasksId: TASKS_ARTIFACT_ID },
      },
    });
    expect(changed).toBe(false);
  });

  it('已勾选任务幂等返回 false', () => {
    const changed = mod.markCompletedTaskInWorkspaceTasks({
      userId: USER_ID,
      fromSessionId: CHILD_SESSION_ID,
      payload: {
        taskMarkers: { taskId: 'T003' },
        artifactRefs: { tasksId: TASKS_ARTIFACT_ID },
      },
    });
    expect(changed).toBe(false);
  });

  it('质量重派时把已完成任务重置为未完成并同步工作区', () => {
    const result = mod.resetTasksForRedispatch({
      userId: USER_ID,
      sessionId: CHILD_SESSION_ID,
      tasksArtifactId: TASKS_ARTIFACT_ID,
      taskIds: ['T001', 'T003', 'T-REVIEW'],
    });
    expect(result.changed).toBe(true);
    expect(result.content).toContain('- [ ] T001 [P] 实现登录接口');
    expect(result.content).toContain('- [ ] T003 已完成任务');
    const row = db.sqliteGet<{ content: string }>('SELECT content FROM artifacts WHERE id = ?', [
      TASKS_ARTIFACT_ID,
    ]);
    expect(row?.content).toBe(result.content);
    const filePath = join(workspaceRoot, '.agentdocs', 'tasks.md');
    expect(readFileSync(filePath, 'utf8')).toContain('- [ ] T003 已完成任务');
  });

  it('质量重派没有已完成任务时返回 changed=false 且不改写', () => {
    const result = mod.resetTasksForRedispatch({
      userId: USER_ID,
      sessionId: CHILD_SESSION_ID,
      tasksArtifactId: TASKS_ARTIFACT_ID,
      taskIds: ['T001', 'T002', 'T-REVIEW'],
    });
    expect(result.changed).toBe(false);
    expect(result.content).toBe(TASKS_MARKDOWN);
  });
});
