import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SSHToolProxy } from '@openAwork/agent-core';
import type { SshRemoteExecutionContext } from '../../tools/ssh-remote-execution.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as ScopeGuardModule from '../../session/executor-write-scope-guard.js';
import type * as AstGrepToolsModule from '../../tools/ast-grep-tools.js';
import type * as EditToolsModule from '../../tools/edit-tools.js';
import type * as MultiEditToolsModule from '../../tools/multi-edit-tool.js';
import type * as PatchToolsModule from '../../tools/apply-patch-tools.js';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-owned-guard-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-owned-guard-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'owned-guard-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-owned-guard';
const PM2_SESSION_ID = 'sess-owned-guard-pm2';
const EXEC_SESSION_ID = 'sess-owned-guard-exec';

let dbModule: typeof DbModule;
let scopeGuard: typeof ScopeGuardModule;
let workspaceTools: typeof WorkspaceToolsModule;
let editTools: typeof EditToolsModule;
let multiEditTools: typeof MultiEditToolsModule;
let patchTools: typeof PatchToolsModule;
let astGrepTools: typeof AstGrepToolsModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  scopeGuard = await import('../../session/executor-write-scope-guard.js');
  workspaceTools = await import('../../tools/workspace-tools.js');
  editTools = await import('../../tools/edit-tools.js');
  multiEditTools = await import('../../tools/multi-edit-tool.js');
  patchTools = await import('../../tools/apply-patch-tools.js');
  astGrepTools = await import('../../tools/ast-grep-tools.js');
});

function seedSession(sessionId: string): void {
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', ?, 'idle')",
    [sessionId, USER_ID, JSON.stringify({ workingDirectory: workspaceRoot })],
  );
}

function seedActiveExecutorHandoff(input: {
  id?: string;
  ownedPaths: string[];
  state?: 'claimed' | 'completed' | 'pending' | 'running';
  toRoleLayer?: 'executor' | 'reviewer';
  taskId?: string;
}): void {
  dbModule.sqliteRun(
    `INSERT INTO handoff_records
       (id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json, state)
     VALUES (?, ?, ?, 'pm2', ?, ?, ?, ?)`,
    [
      input.id ?? 'h-owned-guard-1',
      USER_ID,
      PM2_SESSION_ID,
      input.toRoleLayer ?? 'executor',
      EXEC_SESSION_ID,
      JSON.stringify({
        goal: '实现登录校验模块',
        taskMarkers: { taskId: input.taskId ?? 'T001' },
        ownedPaths: input.ownedPaths,
      }),
      input.state ?? 'running',
    ],
  );
}

beforeEach(() => {
  delete process.env['OPENAWORK_DISABLE_OWNED_PATHS_GUARD'];
  dbModule.sqliteRun('DELETE FROM handoff_records');
  dbModule.sqliteRun('DELETE FROM session_file_reads');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'owned-guard@example.com',
  ]);
  seedSession(PM2_SESSION_ID);
  seedSession(EXEC_SESSION_ID);
});

afterEach(() => {
  delete process.env['OPENAWORK_DISABLE_OWNED_PATHS_GUARD'];
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('executor write scope guard (path rules)', () => {
  it('允许 ownedPaths 精确文件与目录前缀，拒绝后缀碰撞与同前缀旁系文件', () => {
    expect(
      scopeGuard.isPathAllowedByOwnedPaths({
        filePath: join(workspaceRoot, 'src/auth/login.ts'),
        ownedPaths: ['src/auth/login.ts'],
        workspaceRoot,
      }),
    ).toBe(true);
    expect(
      scopeGuard.isPathAllowedByOwnedPaths({
        filePath: join(workspaceRoot, 'src/auth/login.ts.bak'),
        ownedPaths: ['src/auth/login.ts'],
        workspaceRoot,
      }),
    ).toBe(false);
    expect(
      scopeGuard.isPathAllowedByOwnedPaths({
        filePath: join(workspaceRoot, 'src/feature/a.ts'),
        ownedPaths: ['src/feature'],
        workspaceRoot,
      }),
    ).toBe(true);
    expect(
      scopeGuard.isPathAllowedByOwnedPaths({
        filePath: join(workspaceRoot, 'src/feature-extra/a.ts'),
        ownedPaths: ['src/feature'],
        workspaceRoot,
      }),
    ).toBe(false);
  });

  it('相对 filePath 按会话工作目录解析，也不受仓库根更高层目录影响', () => {
    const appDir = join(workspaceRoot, 'app');
    mkdirSync(appDir, { recursive: true });
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ workingDirectory: appDir }),
      EXEC_SESSION_ID,
    ]);
    seedActiveExecutorHandoff({ ownedPaths: ['src/feature/a.ts'] });

    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: 'src/feature/a.ts',
      }),
    ).not.toThrow();
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: 'src/other.ts',
      }),
    ).toThrow(/write_outside_owned_paths/);
    expect(
      scopeGuard.isPathAllowedByOwnedPaths({
        filePath: 'src/feature/a.ts',
        ownedPaths: ['src/feature/a.ts'],
        workspaceRoot: appDir,
      }),
    ).toBe(true);
  });

  it('支持反引号、路径归一化与绝对路径形式的 ownedPath', () => {
    const absOwned = join(workspaceRoot, 'crates/server/src/lib.rs');
    expect(
      scopeGuard.isPathAllowedByOwnedPaths({
        filePath: join(workspaceRoot, 'crates/server/src/lib.rs'),
        ownedPaths: [`\`${absOwned}\``],
        workspaceRoot,
      }),
    ).toBe(true);
    expect(
      scopeGuard.isPathAllowedByOwnedPaths({
        filePath: join(workspaceRoot, 'src/auth/login.ts'),
        ownedPaths: ['./src/auth/../auth/login.ts'],
        workspaceRoot,
      }),
    ).toBe(true);
  });
});

describe('executor write scope guard (active handoff)', () => {
  it('没有活动 executor handoff / ownedPaths 为空 / 非 executor 时放行', () => {
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'src/any.ts'),
      }),
    ).not.toThrow();

    seedActiveExecutorHandoff({ ownedPaths: [] });
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'src/any.ts'),
      }),
    ).not.toThrow();

    dbModule.sqliteRun('DELETE FROM handoff_records');
    seedActiveExecutorHandoff({ ownedPaths: ['src/a.ts'], toRoleLayer: 'reviewer' });
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'src/any.ts'),
      }),
    ).not.toThrow();
  });

  it('活动 executor handoff 内拦截越界写入并给出允许清单与协调指引', () => {
    seedActiveExecutorHandoff({ ownedPaths: ['src/auth/login.ts', 'src/feature'] });
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'src/auth/login.ts'),
      }),
    ).not.toThrow();
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'src/feature/new-file.ts'),
      }),
    ).not.toThrow();
    try {
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'src/other/file.ts'),
      });
      expect.unreachable('应当抛出 ExecutorWriteScopeError');
    } catch (error) {
      expect(error).toBeInstanceOf(scopeGuard.ExecutorWriteScopeError);
      expect(error).toMatchObject({
        code: 'write_outside_owned_paths',
        name: 'ExecutorWriteScopeError',
      });
      const message = (error as Error).message;
      expect(message).toContain('src/other/file.ts');
      expect(message).toContain('src/auth/login.ts');
      expect(message).toContain('submit_execution_result');
    }
  });

  it('工作区外的临时路径不归 ownedPaths 管，但经软链接指回工作区仍按真实路径拦截', () => {
    seedActiveExecutorHandoff({ ownedPaths: ['src/auth/login.ts'] });
    const scratchScript = join(tmpdir(), 'openawork-scratch-script.js');
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: scratchScript,
      }),
    ).not.toThrow();

    if (process.platform === 'win32') return;
    const sharedPath = join(workspaceRoot, 'package.json');
    writeFileSync(sharedPath, '{"name":"shared"}\n', 'utf8');
    const linkPath = join(tmpdir(), 'openawork-scratch-link.json');
    rmSync(linkPath, { force: true });
    symlinkSync(sharedPath, linkPath);
    try {
      expect(() =>
        scopeGuard.assertExecutorWriteAllowed({
          sessionId: EXEC_SESSION_ID,
          filePath: linkPath,
        }),
      ).toThrow(/write_outside_owned_paths/);
    } finally {
      rmSync(linkPath, { force: true });
    }
  });

  it('共享文件越界时额外提示由收口任务统一修改', () => {
    seedActiveExecutorHandoff({ ownedPaths: ['src/auth/login.ts'] });
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'package.json'),
      }),
    ).toThrow(/共享文件.*收口任务/);
  });

  it('只对 running / claimed 生效，completed 后不再拦截；环境开关可关闭', () => {
    seedActiveExecutorHandoff({ ownedPaths: ['src/auth/login.ts'], state: 'completed' });
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'src/other.ts'),
      }),
    ).not.toThrow();

    process.env['OPENAWORK_DISABLE_OWNED_PATHS_GUARD'] = '1';
    dbModule.sqliteRun('DELETE FROM handoff_records');
    seedActiveExecutorHandoff({ ownedPaths: ['src/auth/login.ts'] });
    expect(() =>
      scopeGuard.assertExecutorWriteAllowed({
        sessionId: EXEC_SESSION_ID,
        filePath: join(workspaceRoot, 'src/other.ts'),
      }),
    ).not.toThrow();
  });
});

describe('executor write scope guard (tool integration)', () => {
  beforeEach(() => {
    seedActiveExecutorHandoff({ ownedPaths: ['src/allowed.ts', 'src/feature'] });
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    mkdirSync(join(workspaceRoot, 'src/feature'), { recursive: true });
  });

  it('write 只允许在 ownedPaths 内创建/覆盖，force_overwrite 也不能绕过边界', async () => {
    const allowedPath = join(workspaceRoot, 'src/feature/new.ts');
    await expect(
      workspaceTools.executeWriteTool(
        { path: allowedPath, content: 'export const ok = true;\n' },
        undefined,
        { sessionId: EXEC_SESSION_ID },
      ),
    ).resolves.toMatchObject({ created: true });

    const outsidePath = join(workspaceRoot, 'src/outside.ts');
    await expect(
      workspaceTools.executeWriteTool({ path: outsidePath, content: 'no' }, undefined, {
        sessionId: EXEC_SESSION_ID,
      }),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });

    writeFileSync(outsidePath, 'existing\n', 'utf8');
    await expect(
      workspaceTools.executeWriteTool(
        { path: outsidePath, content: 'force no', force_overwrite: true },
        undefined,
        { sessionId: EXEC_SESSION_ID },
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
    expect(readFileSync(outsidePath, 'utf8')).toBe('existing\n');
  });

  it('职责目录内的软链接指向共享/职责外文件时按真实路径拦截', async () => {
    if (process.platform === 'win32') return;
    const sharedPath = join(workspaceRoot, 'src/package.json');
    writeFileSync(sharedPath, '{"name":"shared"}\n', 'utf8');
    const linkPath = join(workspaceRoot, 'src/feature/escape.json');
    symlinkSync(sharedPath, linkPath);

    await expect(
      workspaceTools.executeWriteTool(
        { path: linkPath, content: '{"name":"overwritten"}\n' },
        undefined,
        { sessionId: EXEC_SESSION_ID },
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
    expect(readFileSync(sharedPath, 'utf8')).toBe('{"name":"shared"}\n');
  });

  it('edit / multi_edit 拒绝修改职责外文件，职责内文件正常编辑', async () => {
    const allowedPath = join(workspaceRoot, 'src/allowed.ts');
    writeFileSync(allowedPath, 'const value = 1;\n', 'utf8');
    const outsidePath = join(workspaceRoot, 'src/outside-edit.ts');
    writeFileSync(outsidePath, 'const value = 1;\n', 'utf8');

    const editTool = editTools.createEditTool(EXEC_SESSION_ID, USER_ID, 'req-1', 'tc-1');
    await expect(
      editTool.execute(
        { filePath: outsidePath, oldString: '1', newString: '2', replaceAll: false },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });

    const allowedResult = await editTool.execute(
      { filePath: allowedPath, oldString: '1', newString: '2', replaceAll: false },
      new AbortController().signal,
    );
    expect(allowedResult.after).toContain('const value = 2;');

    const multiEditTool = multiEditTools.createMultiEditTool(
      EXEC_SESSION_ID,
      USER_ID,
      'req-2',
      'tc-2',
    );
    await expect(
      multiEditTool.execute(
        {
          filePath: outsidePath,
          edits: [{ oldString: '1', newString: '2', replaceAll: false }],
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
  });

  it('patch / 建目录 同样受 ownedPaths 约束且 preflight 先拦截', async () => {
    const allowedUpdatePath = join(workspaceRoot, 'src/allowed.ts');
    writeFileSync(allowedUpdatePath, 'old\n', 'utf8');
    const outsidePath = join(workspaceRoot, 'src/outside-patch.ts');

    await expect(
      patchTools.executeApplyPatch(
        {
          patchText: [
            '*** Begin Patch',
            `*** Update File: ${allowedUpdatePath}`,
            '@@',
            '-old',
            '+new',
            `*** Add File: ${outsidePath}`,
            '+nope',
            '*** End Patch',
          ].join('\n'),
        },
        { sessionId: EXEC_SESSION_ID },
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
    expect(readFileSync(allowedUpdatePath, 'utf8')).toBe('old\n');
    expect(() => readFileSync(outsidePath, 'utf8')).toThrow();

    await expect(
      workspaceTools.executeWorkspaceCreateDirectory(
        { path: join(workspaceRoot, 'src/feature/sub') },
        EXEC_SESSION_ID,
      ),
    ).resolves.toMatchObject({ success: true });
    await expect(
      workspaceTools.executeWorkspaceCreateDirectory(
        { path: join(workspaceRoot, 'src/forbidden-dir') },
        EXEC_SESSION_ID,
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });

    dbModule.sqliteRun('DELETE FROM handoff_records');
    seedActiveExecutorHandoff({ ownedPaths: ['src/parent-created/file.ts'] });
    await expect(
      workspaceTools.executeWorkspaceCreateDirectory(
        { path: join(workspaceRoot, 'src/parent-created') },
        EXEC_SESSION_ID,
      ),
    ).resolves.toMatchObject({ success: true });
  });

  it('ast_grep_replace 写盘模式先校验 ownedPaths（不等待二进制执行）', async () => {
    await expect(
      astGrepTools.executeAstGrepReplace(
        {
          pattern: 'old',
          rewrite: 'new',
          lang: 'typescript',
          paths: ['src/outside-ast.ts'],
          globs: [],
          dryRun: false,
        },
        workspaceRoot,
        EXEC_SESSION_ID,
      ),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
  });

  it('SSH 远端 write / edit / multi_edit / bash 越界写入同样被拦截', async () => {
    const sshRemote = await import('../../tools/ssh-remote-execution.js');
    const writtenPaths: string[] = [];
    const execCommands: string[] = [];
    const proxy: SSHToolProxy = {
      execCommand: async (command) => {
        execCommands.push(command);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      readFile: async () => {
        throw Object.assign(new Error('remote file not found'), { code: 2 });
      },
      readFileBytes: async () => ({
        data: Buffer.alloc(0),
        size: 0,
        truncated: false,
        isDirectory: false,
      }),
      writeFile: async (remotePath) => {
        writtenPaths.push(remotePath);
      },
      listFiles: async () => [],
    };
    const context: SshRemoteExecutionContext = {
      sessionId: EXEC_SESSION_ID,
      boundSessionId: EXEC_SESSION_ID,
      connectionId: 'conn-owned-guard',
      host: '127.0.0.1',
      username: 'dev',
      port: 22,
      baseDir: workspaceRoot,
      proxy,
    };

    const writeResult = await sshRemote.executeSshRemoteTool({
      request: {
        toolCallId: 'ssh-write-1',
        toolName: 'write',
        rawInput: { path: 'src/remote-outside.ts', content: 'x' },
      },
      sessionId: EXEC_SESSION_ID,
      context,
    });
    expect(writeResult?.isError).toBe(true);
    expect(String(writeResult?.output)).toContain('write_outside_owned_paths');

    const editResult = await sshRemote.executeSshRemoteTool({
      request: {
        toolCallId: 'ssh-edit-1',
        toolName: 'edit',
        rawInput: {
          filePath: 'src/remote-outside.ts',
          oldString: 'a',
          newString: 'b',
          replaceAll: false,
        },
      },
      sessionId: EXEC_SESSION_ID,
      context,
    });
    expect(editResult?.isError).toBe(true);
    expect(String(editResult?.output)).toContain('write_outside_owned_paths');

    const multiEditResult = await sshRemote.executeSshRemoteTool({
      request: {
        toolCallId: 'ssh-multi-edit-1',
        toolName: 'multi_edit',
        rawInput: {
          filePath: 'src/remote-outside.ts',
          edits: [{ oldString: 'a', newString: 'b', replaceAll: false }],
        },
      },
      sessionId: EXEC_SESSION_ID,
      context,
    });
    expect(multiEditResult?.isError).toBe(true);
    expect(String(multiEditResult?.output)).toContain('write_outside_owned_paths');

    const execCommandsBeforeBash = execCommands.length;
    const bashResult = await sshRemote.executeSshRemoteTool({
      request: {
        toolCallId: 'ssh-bash-1',
        toolName: 'bash',
        rawInput: { command: 'echo x > src/remote-outside.ts' },
      },
      sessionId: EXEC_SESSION_ID,
      context,
    });
    expect(bashResult?.isError).toBe(true);
    expect(String(bashResult?.output)).toContain('write_outside_owned_paths');
    expect(writtenPaths).toEqual([]);
    expect(execCommands.length).toBe(execCommandsBeforeBash);
  });

  it('SSH 远端 write 经 readlink/realpath 解析软链接后拦截越界目标', async () => {
    const sshRemote = await import('../../tools/ssh-remote-execution.js');
    const sharedPath = join(workspaceRoot, 'src/package.json');
    const writtenPaths: string[] = [];
    const proxy: SSHToolProxy = {
      execCommand: async () => ({
        stdout: `${workspaceRoot}\n${sharedPath}\n`,
        stderr: '',
        exitCode: 0,
      }),
      readFile: async () => {
        throw Object.assign(new Error('remote file not found'), { code: 2 });
      },
      readFileBytes: async () => ({
        data: Buffer.alloc(0),
        size: 0,
        truncated: false,
        isDirectory: false,
      }),
      writeFile: async (remotePath) => {
        writtenPaths.push(remotePath);
      },
      listFiles: async () => [],
    };
    const context: SshRemoteExecutionContext = {
      sessionId: EXEC_SESSION_ID,
      boundSessionId: EXEC_SESSION_ID,
      connectionId: 'conn-owned-guard',
      host: '127.0.0.1',
      username: 'dev',
      port: 22,
      baseDir: workspaceRoot,
      proxy,
    };

    const result = await sshRemote.executeSshRemoteTool({
      request: {
        toolCallId: 'ssh-symlink-write',
        toolName: 'write',
        rawInput: { path: 'src/feature/escape.json', content: '{"x":1}\n' },
      },
      sessionId: EXEC_SESSION_ID,
      context,
    });
    expect(result?.isError).toBe(true);
    expect(String(result?.output)).toContain('write_outside_owned_paths');
    expect(writtenPaths).toEqual([]);
  });

  it('非团队会话（无活动 handoff）原有写工具行为不变', async () => {
    dbModule.sqliteRun('DELETE FROM handoff_records');
    const filePath = join(workspaceRoot, 'src/plain.ts');
    await expect(
      workspaceTools.executeWriteTool({ path: filePath, content: 'plain\n' }, undefined, {
        sessionId: EXEC_SESSION_ID,
      }),
    ).resolves.toMatchObject({ created: true });
  });
});
