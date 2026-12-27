import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as LspToolsModule from '../../tools/lsp-tools.js';
import type * as VirtualLspMcpModule from '../../mcp/virtual-lsp-mcp.js';

const mocks = vi.hoisted(() => ({
  diagnostics: vi.fn(async () => ({})),
  rename: vi.fn(async () => null as unknown),
  touchFile: vi.fn(async () => undefined),
}));

vi.mock('../../lsp/router.js', () => ({
  lspManager: {
    diagnostics: mocks.diagnostics,
    rename: mocks.rename,
    touchFile: mocks.touchFile,
  },
}));

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-owned-lsp-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-owned-lsp-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'owned-lsp-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-owned-lsp';
const PM2_SESSION_ID = 'sess-owned-lsp-pm2';
const EXEC_SESSION_ID = 'sess-owned-lsp-exec';

let dbModule: typeof DbModule;
let lspTools: typeof LspToolsModule;
let virtualLspMcp: typeof VirtualLspMcpModule;
let allowedPath: string;
let outsidePath: string;

const edit = (newText: string) => ({
  range: { start: { line: 0, character: 10 }, end: { line: 0, character: 11 } },
  newText,
});

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  lspTools = await import('../../tools/lsp-tools.js');
  virtualLspMcp = await import('../../mcp/virtual-lsp-mcp.js');
});

function seedSession(sessionId: string): void {
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', ?, 'idle')",
    [sessionId, USER_ID, JSON.stringify({ workingDirectory: workspaceRoot })],
  );
}

beforeEach(() => {
  mocks.rename.mockReset();
  mocks.touchFile.mockClear();
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  allowedPath = join(workspaceRoot, 'src/allowed.ts');
  outsidePath = join(workspaceRoot, 'src/outside.ts');
  writeFileSync(allowedPath, 'const a = 1;\n', 'utf8');
  writeFileSync(outsidePath, 'const b = 1;\n', 'utf8');

  dbModule.sqliteRun('DELETE FROM handoff_records');
  dbModule.sqliteRun('DELETE FROM session_file_reads');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'owned-lsp@example.com',
  ]);
  seedSession(PM2_SESSION_ID);
  seedSession(EXEC_SESSION_ID);
  dbModule.sqliteRun(
    `INSERT INTO handoff_records
       (id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json, state)
     VALUES ('h-owned-lsp-1', ?, ?, 'pm2', 'executor', ?, ?, 'running')`,
    [
      USER_ID,
      PM2_SESSION_ID,
      EXEC_SESSION_ID,
      JSON.stringify({
        goal: '实现登录校验模块',
        taskMarkers: { taskId: 'T001' },
        ownedPaths: ['src/allowed.ts'],
      }),
    ],
  );
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('lsp_rename ownedPaths scope guard', () => {
  it('LSP 返回的 workspace edit 同时修改职责外文件时拒绝落盘', async () => {
    mocks.rename.mockResolvedValue({
      changes: {
        [pathToFileURL(allowedPath).href]: [edit('2')],
        [pathToFileURL(outsidePath).href]: [edit('2')],
      },
    });

    await expect(
      lspTools.executeLspRename(
        { filePath: allowedPath, line: 1, character: 11, newName: 'b' },
        workspaceRoot,
        EXEC_SESSION_ID,
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
    expect(readFileSync(allowedPath, 'utf8')).toBe('const a = 1;\n');
    expect(readFileSync(outsidePath, 'utf8')).toBe('const b = 1;\n');
  });

  it('documentChanges 中从职责外文件 rename 到职责内文件也要拦截源路径', async () => {
    mocks.rename.mockResolvedValue({
      documentChanges: [
        {
          kind: 'rename',
          oldUri: pathToFileURL(outsidePath).href,
          newUri: pathToFileURL(allowedPath).href,
        },
      ],
    });

    await expect(
      lspTools.executeLspRename(
        { filePath: allowedPath, line: 1, character: 11, newName: 'b' },
        workspaceRoot,
        EXEC_SESSION_ID,
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
    expect(readFileSync(outsidePath, 'utf8')).toBe('const b = 1;\n');
  });

  it('全部改动都在 ownedPaths 内时正常应用 workspace edit', async () => {
    mocks.rename.mockResolvedValue({
      changes: {
        [pathToFileURL(allowedPath).href]: [edit('2')],
      },
    });

    const result = await lspTools.executeLspRename(
      { filePath: allowedPath, line: 1, character: 11, newName: 'b' },
      workspaceRoot,
      EXEC_SESSION_ID,
    );
    expect(result.result).toContain('Applied 1 edit');
    expect(readFileSync(allowedPath, 'utf8')).toBe('const a = 2;\n');
  });

  it('虚拟 LSP MCP 的 rename 入口携带 sessionId，越界时在调用 LSP 前拦截', async () => {
    await expect(
      virtualLspMcp.callLspVirtualMcp(EXEC_SESSION_ID, {
        serverId: 'virtual-lsp',
        toolName: 'rename',
        arguments: {
          filePath: 'src/outside.ts',
          line: 1,
          character: 11,
          newName: 'b',
        },
      }),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
    expect(mocks.rename).not.toHaveBeenCalled();
  });
});
