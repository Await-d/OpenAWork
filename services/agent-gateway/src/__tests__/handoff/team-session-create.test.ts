import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as TeamSessionCreateModule from '../../handoff/bus/team-session-create.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let teamSessionCreate: typeof TeamSessionCreateModule;

const USER_ID = 'u-team-session-create';

function seedUser(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'team-session-create@example.com',
  ]);
}

function readSessionMetadata(sessionId: string): Record<string, unknown> {
  const row = dbModule.sqliteGet<{ metadata_json: string }>(
    `SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1`,
    [sessionId],
  );
  expect(row).toBeDefined();
  return JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  teamSessionCreate = await import('../../handoff/bus/team-session-create.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM team_role_session_instances', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser();
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('createTeamSession metadata defaults', () => {
  it('为 reception session 补齐 clarify 对话默认值和空 provider/model', () => {
    const created = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });

    expect(readSessionMetadata(created.sessionId)).toMatchObject({
      defaultProvider: null,
      defaultModel: null,
      dialogueMode: 'clarify',
    });
  });

  it('为子层 session 补齐 coding 对话默认值', () => {
    const parent = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });
    const child = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: parent.sessionId,
    });

    expect(readSessionMetadata(child.sessionId)).toMatchObject({
      defaultProvider: null,
      defaultModel: null,
      dialogueMode: 'coding',
    });
  });

  it('保留调用方显式提供的 metadata 字段', () => {
    const created = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
      metadataJson: JSON.stringify({
        defaultProvider: 'provider-from-caller',
        defaultModel: 'model-from-caller',
        dialogueMode: 'programmer',
        source: 'test',
      }),
    });

    expect(readSessionMetadata(created.sessionId)).toEqual({
      defaultProvider: 'provider-from-caller',
      defaultModel: 'model-from-caller',
      dialogueMode: 'programmer',
      source: 'test',
    });
  });

  it('metadataJson 非法时回退为空对象并补齐默认值', () => {
    const created = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'pm1',
      metadataJson: '{not-json',
    });

    expect(readSessionMetadata(created.sessionId)).toEqual({
      defaultProvider: null,
      defaultModel: null,
      dialogueMode: 'coding',
    });
  });
});

describe('findOrCreateTeamRoleSession', () => {
  it('画像匹配时复用同层历史角色身份，但创建空白新会话', () => {
    const root = teamSessionCreate.createTeamSession({ userId: USER_ID, roleLayer: 'reception' });
    const roles = Array.from({ length: 8 }, (_, index) =>
      teamSessionCreate.findOrCreateTeamRoleSession({
        userId: USER_ID,
        roleLayer: 'executor',
        teamParentSessionId: root.sessionId,
        personaKey: `executor:role-${index}`,
        displayName: `角色 ${index}`,
        taskProfile: { kind: index === 0 ? 'fix' : 'build', surface: 'backend' },
      }),
    );
    dbModule.sqliteRun(
      `INSERT INTO handoff_records (
         id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json, state, completed_at
       ) VALUES ('history-fix', ?, ?, 'pm2', 'executor', ?, ?, 'completed', datetime('now'))`,
      [
        USER_ID,
        root.sessionId,
        roles[0]!.sessionId,
        JSON.stringify({ taskProfile: { kind: 'fix', surface: 'backend' } }),
      ],
    );

    const reused = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:new-slot',
      displayName: '新角色',
      taskProfile: { kind: 'fix', surface: 'backend' },
    });

    expect(reused.sessionId).not.toBe(roles[0]!.sessionId);
    expect(readSessionMetadata(reused.sessionId)).toMatchObject({
      teamRoleInstance: {
        personaKey: 'executor:role-0',
        displayName: '角色 0',
        taskProfile: { kind: 'fix', surface: 'backend' },
      },
    });
    expect(
      dbModule.sqliteGet<{ messages_json: string }>(
        `SELECT messages_json FROM sessions WHERE id = ? LIMIT 1`,
        [reused.sessionId],
      )?.messages_json,
    ).toBe('[]');
    dbModule.sqliteRun(
      `INSERT INTO handoff_records (
         id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json, state, completed_at
       ) VALUES ('history-reused', ?, ?, 'pm2', 'executor', ?, ?, 'completed', datetime('now'))`,
      [
        USER_ID,
        root.sessionId,
        reused.sessionId,
        JSON.stringify({ taskProfile: { kind: 'build', surface: 'ui' } }),
      ],
    );
    const reusedAgain = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:another-new-slot',
      displayName: '另一个新角色',
      taskProfile: { kind: 'fix', surface: 'ui' },
    });
    expect(readSessionMetadata(reusedAgain.sessionId)).toMatchObject({
      teamRoleInstance: { personaKey: 'executor:role-0' },
    });
  });

  it('画像类型不匹配时创建空白对话且不增加角色身份数', () => {
    const root = teamSessionCreate.createTeamSession({ userId: USER_ID, roleLayer: 'reception' });
    const roles = Array.from({ length: 8 }, (_, index) =>
      teamSessionCreate.findOrCreateTeamRoleSession({
        userId: USER_ID,
        roleLayer: 'executor',
        teamParentSessionId: root.sessionId,
        personaKey: `executor:role-${index}`,
        displayName: `角色 ${index}`,
        taskProfile: { kind: 'build', surface: 'backend' },
      }),
    );
    dbModule.sqliteRun(
      `INSERT INTO handoff_records (
         id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json, state, completed_at
       ) VALUES ('history-build', ?, ?, 'pm2', 'executor', ?, ?, 'completed', datetime('now'))`,
      [
        USER_ID,
        root.sessionId,
        roles[0]!.sessionId,
        JSON.stringify({ taskProfile: { kind: 'build', surface: 'backend' } }),
      ],
    );

    const created = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:new-slot',
      displayName: '新角色',
      taskProfile: { kind: 'review', surface: 'backend' },
    });

    expect(created.sessionId).not.toBe(roles[0]!.sessionId);
    expect(readSessionMetadata(created.sessionId)).not.toHaveProperty('teamRoleInstance');
    expect(
      dbModule.sqliteGet<{ count: number }>(
        `SELECT COUNT(DISTINCT persona_key) AS count
           FROM team_role_session_instances
          WHERE user_id = ? AND root_session_id = ? AND role_layer = 'executor'`,
        [USER_ID, root.sessionId],
      )?.count,
    ).toBe(8);
    expect(
      dbModule.sqliteGet<{ messages_json: string }>(
        `SELECT messages_json FROM sessions WHERE id = ? LIMIT 1`,
        [created.sessionId],
      )?.messages_json,
    ).toBe('[]');
  });
  it('同一根会话、层级和 personaKey 会复用同一个角色 session', () => {
    const root = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });

    const first = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
      handoffState: 'running',
    });
    const second = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
      handoffState: 'running',
    });

    expect(second.sessionId).toBe(first.sessionId);
    expect(readSessionMetadata(first.sessionId)).toMatchObject({
      teamRoleInstance: {
        rootSessionId: root.sessionId,
        roleLayer: 'executor',
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
      },
    });
    expect(
      dbModule.sqliteGet<{ count: number }>(
        `SELECT COUNT(*) AS count
           FROM team_role_session_instances
          WHERE user_id = ?
            AND root_session_id = ?
            AND parent_session_id = ?
            AND role_layer = 'executor'
            AND persona_key = 'executor:frontend'
            AND session_id = ?`,
        [USER_ID, root.sessionId, root.sessionId, first.sessionId],
      ),
    ).toMatchObject({ count: 1 });
  });

  it('处于 failed/cancelled 的角色 session 不会被新 handoff 复用', () => {
    const root = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });
    const first = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
      handoffState: 'running',
    });
    dbModule.sqliteRun(`UPDATE sessions SET substate = 'failed' WHERE id = ?`, [first.sessionId]);

    const second = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
      handoffState: 'running',
    });
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  it('同 personaKey 的角色 session 存在活跃 handoff 时会创建新的 session', () => {
    const root = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });

    const first = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
      handoffState: 'running',
    });
    dbModule.sqliteRun(
      `INSERT INTO handoff_records (
         id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json, state
       ) VALUES ('active-handoff', ?, ?, 'pm2', 'executor', ?, '{}', 'running')`,
      [USER_ID, root.sessionId, first.sessionId],
    );

    const second = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
      handoffState: 'running',
    });

    expect(second.sessionId).not.toBe(first.sessionId);
    // 并发实例不再互相覆盖：同一 personaKey 下保留两个 session 绑定。
    const boundSessionIds = dbModule
      .sqliteAll<{ session_id: string }>(
        `SELECT session_id
           FROM team_role_session_instances
          WHERE user_id = ?
            AND root_session_id = ?
            AND parent_session_id = ?
            AND role_layer = 'executor'
            AND persona_key = 'executor:frontend'`,
        [USER_ID, root.sessionId, root.sessionId],
      )
      .map((row) => row.session_id)
      .sort();
    expect(boundSessionIds).toEqual([first.sessionId, second.sessionId].sort());
  });

  it('旧 metadata 中已重复存在的角色 session 会收敛到单个数据库绑定', () => {
    const root = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });
    const firstLegacy = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      teamRoleInstance: {
        rootSessionId: root.sessionId,
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
      },
    });
    const secondLegacy = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      teamRoleInstance: {
        rootSessionId: root.sessionId,
        personaKey: 'executor:frontend',
        displayName: '前端开发者',
      },
    });

    const resolved = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
    });
    const resolvedAgain = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
    });

    expect([firstLegacy.sessionId, secondLegacy.sessionId]).toContain(resolved.sessionId);
    expect(resolvedAgain.sessionId).toBe(resolved.sessionId);
    expect(
      dbModule.sqliteGet<{ count: number }>(
        `SELECT COUNT(*) AS count
           FROM team_role_session_instances
          WHERE user_id = ?
            AND root_session_id = ?
            AND parent_session_id = ?
            AND role_layer = 'executor'
            AND persona_key = 'executor:frontend'`,
        [USER_ID, root.sessionId, root.sessionId],
      ),
    ).toMatchObject({ count: 1 });
    // 同一 personaKey 允许多个并发实例：重复绑定不再被 persona 唯一键拦截，
    // 但同一 session_id 仍然唯一。
    expect(() => {
      dbModule.sqliteRun(
        `INSERT INTO team_role_session_instances (
           id, user_id, root_session_id, parent_session_id, role_layer, persona_key, session_id
         ) VALUES ('duplicate-session-binding', ?, ?, ?, 'executor', 'executor:frontend', ?)`,
        [USER_ID, root.sessionId, root.sessionId, resolved.sessionId],
      );
    }).toThrow();
  });

  it('同一 personaKey 的多个并发实例各自保留绑定，不互相覆盖', () => {
    const root = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });

    const first = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
    });
    dbModule.sqliteRun(
      `INSERT INTO handoff_records (
         id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json, state
       ) VALUES ('active-first', ?, ?, 'pm2', 'executor', ?, '{}', 'running')`,
      [USER_ID, root.sessionId, first.sessionId],
    );
    const second = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
    });
    expect(second.sessionId).not.toBe(first.sessionId);

    const rows = dbModule.sqliteAll<{ session_id: string }>(
      `SELECT session_id FROM team_role_session_instances
        WHERE user_id = ? AND root_session_id = ? AND role_layer = 'executor'
          AND persona_key = 'executor:frontend'`,
      [USER_ID, root.sessionId],
    );
    expect(rows.map((row) => row.session_id).sort()).toEqual(
      [first.sessionId, second.sessionId].sort(),
    );
  });

  it('同根会话但不同父节点时不会复用同一个角色 session', () => {
    const root = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });
    const pm1A = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'pm1',
      teamParentSessionId: root.sessionId,
    });
    const pm1B = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'pm1',
      teamParentSessionId: root.sessionId,
    });

    const childFromA = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: pm1A.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
    });
    const childFromB = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: pm1B.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
    });

    expect(childFromB.sessionId).not.toBe(childFromA.sessionId);
    expect(
      dbModule.sqliteGet<{ count: number }>(
        `SELECT COUNT(*) AS count
           FROM team_role_session_instances
          WHERE user_id = ?
            AND root_session_id = ?
            AND role_layer = 'executor'
            AND persona_key = 'executor:frontend'`,
        [USER_ID, root.sessionId],
      ),
    ).toMatchObject({ count: 2 });
  });

  it('同一层级的不同 personaKey 会创建不同角色 session', () => {
    const root = teamSessionCreate.createTeamSession({
      userId: USER_ID,
      roleLayer: 'reception',
    });

    const frontend = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
    });
    const backend = teamSessionCreate.findOrCreateTeamRoleSession({
      userId: USER_ID,
      roleLayer: 'executor',
      teamParentSessionId: root.sessionId,
      personaKey: 'executor:backend',
      displayName: '后端开发者',
    });

    expect(backend.sessionId).not.toBe(frontend.sessionId);
  });
});
