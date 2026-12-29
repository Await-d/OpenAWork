/**
 * 团队子会话 SSH 工作区解析测试。
 *
 * 旧版 watcher 创建的子会话可能只继承 workingDirectory 而没有 sshConnectionId；
 * 解析器必须沿父链找到同工作目录的 SSH 绑定，避免把远端路径误判成本机路径。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as WorkspaceResolutionModule from '../../session/session-workspace-resolution.js';

let db: typeof DbModule;
let resolution: typeof WorkspaceResolutionModule;

const USER_ID = 'u-resolution-ssh';
const ROOT_ID = 's-resolution-ssh-root';

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  resolution = await import('../../session/session-workspace-resolution.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM sessions');
  db.sqliteRun('DELETE FROM users');
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, 'resssh@test', 'x')", [
    USER_ID,
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json)
     VALUES (?, ?, 'root', ?)`,
    [
      ROOT_ID,
      USER_ID,
      JSON.stringify({ workingDirectory: '/remote/app', sshConnectionId: 'ssh-conn-1' }),
    ],
  );
});

function seedChild(sessionId: string, metadata: Record<string, unknown>): void {
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, team_parent_session_id)
     VALUES (?, ?, 'child', ?, ?)`,
    [sessionId, USER_ID, JSON.stringify(metadata), ROOT_ID],
  );
}

describe('resolveSessionWorkspaceResolution · SSH 子会话', () => {
  it('旧子会话只继承 workingDirectory 时沿父链识别为 remote', () => {
    seedChild('s-child-legacy', { workingDirectory: '/remote/app' });

    expect(
      resolution.resolveSessionWorkspaceResolution({
        metadataJson: JSON.stringify({ workingDirectory: '/remote/app' }),
        sessionId: 's-child-legacy',
        userId: USER_ID,
      }),
    ).toEqual({ path: '/remote/app', remote: true });
  });

  it('显式 sshConnectionId:null 表示已切回本地，不再继承父链 remote', () => {
    seedChild('s-child-local', { workingDirectory: '/remote/app', sshConnectionId: null });

    expect(
      resolution.resolveSessionWorkspaceResolution({
        metadataJson: JSON.stringify({ workingDirectory: '/remote/app', sshConnectionId: null }),
        sessionId: 's-child-local',
        userId: USER_ID,
      }),
    ).toEqual({ path: '/remote/app', remote: false });
  });

  it('子会话直接使用不同工作目录时不误判为远端', () => {
    seedChild('s-child-other', { workingDirectory: '/local/other' });

    expect(
      resolution.resolveSessionWorkspaceResolution({
        metadataJson: JSON.stringify({ workingDirectory: '/local/other' }),
        sessionId: 's-child-other',
        userId: USER_ID,
      }),
    ).toEqual({ path: '/local/other', remote: false });
  });

  it('子会话没有 direct workingDirectory 时沿父链继承 remote', () => {
    seedChild('s-child-empty', {});

    expect(
      resolution.resolveSessionWorkspaceResolution({
        metadataJson: '{}',
        sessionId: 's-child-empty',
        userId: USER_ID,
      }),
    ).toEqual({ path: '/remote/app', remote: true });
  });
});
