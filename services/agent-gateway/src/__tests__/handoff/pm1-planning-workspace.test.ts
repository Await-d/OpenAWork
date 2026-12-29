/**
 * PM1 规划工作目录解析测试。
 *
 * PM1 会话可能没有直接写入 metadata.workingDirectory（例如通过通用团队会话接口
 * 创建），必须沿 team_parent_session_id 递归解析到父会话工作区，否则规划时会跳过
 * `.agentdocs` / 项目证据收集。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as Pm1RunnerModule from '../../handoff/runner/pm1-runner.js';

let db: typeof DbModule;
let pm1Runner: typeof Pm1RunnerModule;

const USER_ID = 'u-pm1-workspace';
const ROOT_SESSION_ID = 's-pm1-workspace-root';
const CHILD_SESSION_ID = 's-pm1-workspace-child';
const WORKSPACE_ROOT = '/tmp/openawork-pm1-planning-workspace';

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  pm1Runner = await import('../../handoff/runner/pm1-runner.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM sessions');
  db.sqliteRun('DELETE FROM users');
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, 'pm1ws@test', 'x')", [
    USER_ID,
  ]);
  db.sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    ROOT_SESSION_ID,
    USER_ID,
    'reception',
    JSON.stringify({ workingDirectory: WORKSPACE_ROOT }),
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, team_parent_session_id, role_layer)
     VALUES (?, ?, ?, '{}', ?, 'pm1')`,
    [CHILD_SESSION_ID, USER_ID, 'pm1', ROOT_SESSION_ID],
  );
});

describe('resolvePm1PlanningWorkingDirectory', () => {
  it('PM1 子会话没有直接 workingDirectory 时沿父链解析到工作区根', () => {
    expect(
      pm1Runner.resolvePm1PlanningWorkingDirectory({
        sessionId: CHILD_SESSION_ID,
        userId: USER_ID,
      }),
    ).toBe(WORKSPACE_ROOT);
  });

  it('会话自身有直接 workingDirectory 时优先使用自身', () => {
    const ownWorkspace = '/tmp/openawork-pm1-own-workspace';
    db.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ workingDirectory: ownWorkspace }),
      CHILD_SESSION_ID,
    ]);

    expect(
      pm1Runner.resolvePm1PlanningWorkingDirectory({
        sessionId: CHILD_SESSION_ID,
        userId: USER_ID,
      }),
    ).toBe(ownWorkspace);
  });

  it('SSH 绑定父会话的 PM1 子会话解析为 remote', () => {
    db.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ workingDirectory: WORKSPACE_ROOT, sshConnectionId: 'ssh-pm1' }),
      ROOT_SESSION_ID,
    ]);

    expect(
      pm1Runner.resolvePm1PlanningWorkspace({
        sessionId: CHILD_SESSION_ID,
        userId: USER_ID,
      }),
    ).toEqual({ path: WORKSPACE_ROOT, remote: true });
  });

  it('无工作目录且无父链时返回 null', () => {
    db.sqliteRun(
      'UPDATE sessions SET metadata_json = ?, team_parent_session_id = NULL WHERE id = ?',
      ['{}', CHILD_SESSION_ID],
    );

    expect(
      pm1Runner.resolvePm1PlanningWorkingDirectory({
        sessionId: CHILD_SESSION_ID,
        userId: USER_ID,
      }),
    ).toBeNull();
  });
});
