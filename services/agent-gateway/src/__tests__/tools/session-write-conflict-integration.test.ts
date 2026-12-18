import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as EditToolsModule from '../../tools/edit-tools.js';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';
import type * as FileReadsModule from '../../session/session-file-reads.js';
import type * as GuardModule from '../../session/session-file-conflict-guard.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-write-conflict-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-write-conflict-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'write-conflict-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-write-conflict';
const SESSION_A = 'sess-write-conflict-a';
const SESSION_B = 'sess-write-conflict-b';

let dbModule: typeof DbModule;
let workspaceTools: typeof WorkspaceToolsModule;
let editTools: typeof EditToolsModule;
let fileReads: typeof FileReadsModule;
let guard: typeof GuardModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  workspaceTools = await import('../../tools/workspace-tools.js');
  editTools = await import('../../tools/edit-tools.js');
  fileReads = await import('../../session/session-file-reads.js');
  guard = await import('../../session/session-file-conflict-guard.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_file_reads');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'write-conflict@example.com',
  ]);
  for (const sessionId of [SESSION_A, SESSION_B]) {
    dbModule.sqliteRun(
      "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', ?, 'idle')",
      [sessionId, USER_ID, JSON.stringify({ workingDirectory: workspaceRoot })],
    );
  }
});

describe('跨会话写冲突防护（工具层）', () => {
  it('A 读 → B 写 → A 写被拒，重新读取后可写', async () => {
    const filePath = join(workspaceRoot, 'shared-write.txt');
    writeFileSync(filePath, 'v1');
    fileReads.recordFileRead(SESSION_A, filePath);

    await workspaceTools.executeWriteTool({ content: 'v2-from-b', path: filePath }, undefined, {
      sessionId: SESSION_B,
    });
    expect(readFileSync(filePath, 'utf8')).toBe('v2-from-b');

    await expect(
      workspaceTools.executeWriteTool({ content: 'v2-from-a', path: filePath }, undefined, {
        sessionId: SESSION_A,
      }),
    ).rejects.toBeInstanceOf(guard.FileWriteConflictError);
    expect(readFileSync(filePath, 'utf8')).toBe('v2-from-b');

    // force_overwrite 可显式覆盖
    await workspaceTools.executeWriteTool(
      { content: 'v3-force', force_overwrite: true, path: filePath },
      undefined,
      { sessionId: SESSION_A },
    );
    expect(readFileSync(filePath, 'utf8')).toBe('v3-force');
  });

  it('A 读 → B 写 → A 的 edit 被拒（不会基于新内容悄悄替换）', async () => {
    const filePath = join(workspaceRoot, 'shared-edit.txt');
    writeFileSync(filePath, 'const a = 1;\n');
    fileReads.recordFileRead(SESSION_A, filePath);

    await workspaceTools.executeWriteTool(
      { content: 'const a = 1;\nconst b = 2;\n', path: filePath },
      undefined,
      { sessionId: SESSION_B },
    );

    const editTool = editTools.createEditTool(SESSION_A, USER_ID, 'req-1', 'tc-1');
    await expect(
      editTool.execute(
        { filePath, newString: 'const a = 10;', oldString: 'const a = 1;', replaceAll: false },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(guard.FileWriteConflictError);

    // 重新读取刷新基线后可正常编辑
    fileReads.recordFileRead(SESSION_A, filePath);
    const result = await editTool.execute(
      { filePath, newString: 'const a = 10;', oldString: 'const a = 1;', replaceAll: false },
      new AbortController().signal,
    );
    expect(result.after).toContain('const a = 10;');
  });

  it('新建文件不受冲突门影响', async () => {
    const filePath = join(workspaceRoot, 'brand-new.txt');
    const result = await workspaceTools.executeWriteTool(
      { content: 'new', path: filePath },
      undefined,
      { sessionId: SESSION_A },
    );
    expect(result.created).toBe(true);
  });
});
