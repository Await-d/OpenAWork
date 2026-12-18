import { mkdtempSync, utimesSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as GuardModule from '../../session/session-file-conflict-guard.js';
import type * as FileReadsModule from '../../session/session-file-reads.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-write-guard-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-write-guard-ws-'));
const filePath = join(workspaceRoot, 'a.txt');

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'write-guard-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const SESSION_ID = 'sess-write-guard';
const USER_ID = 'u-write-guard';

let dbModule: typeof DbModule;
let guard: typeof GuardModule;
let fileReads: typeof FileReadsModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  guard = await import('../../session/session-file-conflict-guard.js');
  fileReads = await import('../../session/session-file-reads.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_file_reads');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'write-guard@example.com',
  ]);
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', '{}', 'idle')",
    [SESSION_ID, USER_ID],
  );
  writeFileSync(filePath, 'v1');
});

afterEach(() => {
  delete process.env['OPENAWORK_DISABLE_WRITE_CONFLICT_GUARD'];
});

describe('write conflict guard', () => {
  it('本会话读过且文件未变：放行', async () => {
    fileReads.recordFileRead(SESSION_ID, filePath);
    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
    ).resolves.toBeUndefined();
  });

  it('另一个会话改了文件：拒绝并给出 file_changed_since_read', async () => {
    fileReads.recordFileRead(SESSION_ID, filePath);
    writeFileSync(filePath, 'v2-changed');

    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
    ).rejects.toMatchObject({
      code: 'file_changed_since_read',
      name: 'FileWriteConflictError',
    });
  });

  it('重新记录基线后放行；force 可覆盖；环境开关可关闭', async () => {
    fileReads.recordFileRead(SESSION_ID, filePath);
    writeFileSync(filePath, 'v2-changed');

    await guard.recordFileBaseline(SESSION_ID, filePath);
    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
    ).resolves.toBeUndefined();

    writeFileSync(filePath, 'v3-changed');
    await expect(
      guard.assertFileWriteBaseline({ filePath, force: true, sessionId: SESSION_ID }),
    ).resolves.toBeUndefined();

    process.env['OPENAWORK_DISABLE_WRITE_CONFLICT_GUARD'] = '1';
    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
    ).resolves.toBeUndefined();
  });

  it('没有基线时放行（读前编辑强校验默认关闭）', async () => {
    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
    ).resolves.toBeUndefined();
  });

  it('内容相同但 mtime 变化不误报（有 sha256 时只比内容）', async () => {
    fileReads.recordFileRead(SESSION_ID, filePath);
    const future = new Date(Date.now() + 60_000);
    utimesSync(filePath, future, future);

    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
    ).resolves.toBeUndefined();
  });

  it('文件被删除时拒绝；清空基线后放行', async () => {
    fileReads.recordFileRead(SESSION_ID, filePath);
    unlinkSync(filePath);

    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
    ).rejects.toMatchObject({ code: 'file_changed_since_read' });

    guard.clearFileBaseline(SESSION_ID, filePath);
    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
    ).resolves.toBeUndefined();
  });

  it('大文件只记 stat：mtime/size 变化会拒绝', async () => {
    const bigPath = join(workspaceRoot, 'big.bin');
    writeFileSync(bigPath, Buffer.alloc(2 * 1024 * 1024 + 10, 1));
    fileReads.recordFileRead(SESSION_ID, bigPath);

    writeFileSync(bigPath, Buffer.alloc(2 * 1024 * 1024 + 20, 1));
    await expect(
      guard.assertFileWriteBaseline({ filePath: bigPath, sessionId: SESSION_ID }),
    ).rejects.toMatchObject({ code: 'file_changed_since_read' });
  });
});
