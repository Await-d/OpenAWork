import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as CheckpointBusModule from '../../session/session-checkpoint-events-bus.js';
import type * as CheckpointStoreModule from '../../session/session-checkpoint-store.js';
import type * as MetadataModule from '../../session/session-workspace-metadata.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-session-checkpoint-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-session-checkpoint-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'session-checkpoint-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const SESSION_ID = 'sess-checkpoint';
const USER_ID = 'u-checkpoint';
const OTHER_USER_ID = 'u-checkpoint-other';

let dbModule: typeof DbModule;
let store: typeof CheckpointStoreModule;
let metadataModule: typeof MetadataModule;
let checkpointBus: typeof CheckpointBusModule;

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedSession(id: string, userId: string, metadata: Record<string, unknown> = {}): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'session', ?, 'idle')`,
    [id, userId, JSON.stringify(metadata)],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../session/session-checkpoint-store.js');
  metadataModule = await import('../../session/session-workspace-metadata.js');
  checkpointBus = await import('../../session/session-checkpoint-events-bus.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  seedUser(USER_ID);
  seedUser(OTHER_USER_ID);
  seedSession(SESSION_ID, USER_ID, { modelId: 'model-keep' });
});

describe('session-checkpoint-store', () => {
  it('写入后可按会话读取，并保留其它 metadata 字段', () => {
    const written = store.writeSessionCheckpoint({
      checkpoint: {
        blockedReason: '等上游接口',
        nextStep: '补集成测试',
        note: '实现已完成，卡在鉴权',
        phase: 'blocked',
      },
      sessionId: SESSION_ID,
      updatedBy: 'agent',
      userId: USER_ID,
    });

    expect(written).toMatchObject({
      blockedReason: '等上游接口',
      nextStep: '补集成测试',
      note: '实现已完成，卡在鉴权',
      phase: 'blocked',
      updatedBy: 'agent',
    });
    expect(written?.updatedAt).toBeGreaterThan(0);

    const read = store.readSessionCheckpointForSession({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(read).toEqual(written);

    const raw = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [SESSION_ID],
    );
    expect(JSON.parse(raw?.metadata_json ?? '{}')).toMatchObject({
      checkpoint: written,
      modelId: 'model-keep',
    });
  });

  it('跨用户不可写、不可读', () => {
    expect(
      store.writeSessionCheckpoint({
        checkpoint: { note: '越权', phase: 'todo' },
        sessionId: SESSION_ID,
        updatedBy: 'user',
        userId: OTHER_USER_ID,
      }),
    ).toBeNull();
    expect(
      store.readSessionCheckpointForSession({ sessionId: SESSION_ID, userId: OTHER_USER_ID }),
    ).toBeNull();
  });

  it('会话不存在时返回 null', () => {
    expect(
      store.writeSessionCheckpoint({
        checkpoint: { note: '不存在', phase: 'todo' },
        sessionId: 'missing',
        updatedBy: 'agent',
      }),
    ).toBeNull();
    expect(store.readSessionCheckpointForSession({ sessionId: 'missing' })).toBeNull();
  });

  it('非法 phase / 超长 note 抛 400', () => {
    expect(() =>
      store.writeSessionCheckpoint({
        checkpoint: { note: 'x', phase: 'unknown' as never },
        sessionId: SESSION_ID,
        updatedBy: 'agent',
      }),
    ).toThrow('会话检查点参数无效。');

    expect(() =>
      store.writeSessionCheckpoint({
        checkpoint: { note: 'x'.repeat(2001), phase: 'todo' },
        sessionId: SESSION_ID,
        updatedBy: 'agent',
      }),
    ).toThrow('会话检查点参数无效。');
  });

  it('metadata PATCH schema 接受 checkpoint，并拒绝未知 phase', () => {
    const accepted = metadataModule.validateSessionMetadataPatch({
      checkpoint: { note: '手动修正', phase: 'in-review' },
    });
    expect(accepted.success).toBe(true);

    const rejected = metadataModule.validateSessionMetadataPatch({
      checkpoint: { note: '未知', phase: 'unknown' },
    });
    expect(rejected.success).toBe(false);
  });

  it('readSessionCheckpointFromJson 对空 / 坏数据返回 null', () => {
    expect(metadataModule.readSessionCheckpointFromJson(null)).toBeNull();
    expect(metadataModule.readSessionCheckpointFromJson('not-json')).toBeNull();
    expect(
      metadataModule.readSessionCheckpointFromJson(
        JSON.stringify({ checkpoint: { phase: 'todo', note: 'ok' } }),
      ),
    ).toBeNull();
  });

  it('写入后广播 checkpoint 事件', () => {
    const events: Array<{ checkpoint: unknown; sessionId: string; userId: string }> = [];
    const unsubscribe = checkpointBus.subscribeToSessionCheckpointEvents((event) => {
      events.push(event);
    });

    store.writeSessionCheckpoint({
      checkpoint: { note: '开始实现', phase: 'in-progress' },
      sessionId: SESSION_ID,
      updatedBy: 'agent',
      userId: USER_ID,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      checkpoint: { note: '开始实现', phase: 'in-progress' },
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    unsubscribe();
  });

  it('blocked 写 actionable 提醒，离开 blocked 后收口', () => {
    store.writeSessionCheckpoint({
      checkpoint: { blockedReason: '等接口', note: '卡住了', phase: 'blocked' },
      sessionId: SESSION_ID,
      updatedBy: 'agent',
      userId: USER_ID,
    });

    const notification = dbModule.sqliteGet<{ kind: string; status: string; title: string }>(
      `SELECT kind, status, title FROM notifications
        WHERE session_id = ? AND event_type = 'session_checkpoint_blocked'
        ORDER BY rowid DESC LIMIT 1`,
      [SESSION_ID],
    );
    expect(notification).toMatchObject({
      kind: 'actionable',
      status: 'unread',
      title: '会话受阻，需要你处理',
    });

    store.writeSessionCheckpoint({
      checkpoint: { note: '接口好了，继续', phase: 'in-progress' },
      sessionId: SESSION_ID,
      updatedBy: 'agent',
      userId: USER_ID,
    });

    const expired = dbModule.sqliteGet<{ status: string }>(
      `SELECT status FROM notifications
        WHERE session_id = ? AND event_type = 'session_checkpoint_blocked'
        ORDER BY rowid DESC LIMIT 1`,
      [SESSION_ID],
    );
    expect(expired?.status).toBe('expired');
  });
});
