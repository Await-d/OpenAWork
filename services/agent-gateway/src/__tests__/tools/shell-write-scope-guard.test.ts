import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as ShellGuardModule from '../../tools/shell-write-scope-guard.js';
import type * as BashToolsModule from '../../tools/bash-tools.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-shell-guard-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-shell-guard-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'shell-guard-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-shell-guard';
const PM2_SESSION_ID = 'sess-shell-guard-pm2';
const EXEC_SESSION_ID = 'sess-shell-guard-exec';

let dbModule: typeof DbModule;
let shellGuard: typeof ShellGuardModule;
let bashTools: typeof BashToolsModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  shellGuard = await import('../../tools/shell-write-scope-guard.js');
  bashTools = await import('../../tools/bash-tools.js');
});

beforeEach(() => {
  delete process.env['OPENAWORK_DISABLE_OWNED_PATHS_GUARD'];
  dbModule.sqliteRun('DELETE FROM handoff_records');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'shell-guard@example.com',
  ]);
  for (const sessionId of [PM2_SESSION_ID, EXEC_SESSION_ID]) {
    dbModule.sqliteRun(
      "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', ?, 'idle')",
      [sessionId, USER_ID, JSON.stringify({ workingDirectory: workspaceRoot })],
    );
  }
  dbModule.sqliteRun(
    `INSERT INTO handoff_records
       (id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json, state)
     VALUES ('h-shell-guard', ?, ?, 'pm2', 'executor', ?, ?, 'running')`,
    [
      USER_ID,
      PM2_SESSION_ID,
      EXEC_SESSION_ID,
      JSON.stringify({
        goal: '实现功能模块',
        taskMarkers: { taskId: 'T001' },
        ownedPaths: ['src/feature'],
      }),
    ],
  );
});

afterEach(() => {
  delete process.env['OPENAWORK_DISABLE_OWNED_PATHS_GUARD'];
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
});

function violations(
  command: string,
  workdir = '/ws',
  ownedPaths: readonly string[] = ['src/feature'],
) {
  return shellGuard.collectShellWriteViolations({
    command,
    workdir,
    workspaceRoot: '/ws',
    ownedPaths,
    canonicalize: false,
  });
}

describe('shell write scope target extraction', () => {
  it('重定向与常见写命令允许职责内路径，拒绝职责外路径', () => {
    expect(violations('echo hi > src/feature/a.ts')).toEqual([]);
    expect(violations('echo hi > src/other.ts').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations('echo hi >> src/other.ts 2>&1').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations('tee -a src/feature/a.ts')).toEqual([]);
    expect(violations('tee -a src/other.ts').map((item) => item.display)).toEqual(['src/other.ts']);
    expect(violations('touch src/other.ts').map((item) => item.display)).toEqual(['src/other.ts']);
    expect(violations('rm -rf src/feature/sub')).toEqual([]);
    expect(violations('rm -rf src/other.ts').map((item) => item.display)).toEqual(['src/other.ts']);
    expect(violations('mkdir -p src/feature/new')).toEqual([]);
    expect(violations('cp src/feature/a.ts src/other.ts').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations('mv src/other.ts src/feature/moved.ts').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations('ln -s src/feature/a.ts src/other.ts').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(
      violations('dd if=/dev/zero of=src/other.bin count=1').map((item) => item.display),
    ).toEqual(['src/other.bin']);
  });

  it('sed / perl 原地修改仅在 -i 时校验，脚本正文里的路径不误判', () => {
    expect(violations("sed 's/src/other.ts/src/other.ts/' src/feature/a.ts")).toEqual([]);
    expect(violations("sed -i 's/a/b/' src/feature/a.ts")).toEqual([]);
    expect(violations("sed -i 's/a/b/' src/other.ts").map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations("sed -i.bak -e 's/a/b/' src/other.ts").map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations("perl -pi -e 's/a/b/' src/other.ts").map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations("perl -pe 's/a/b/' src/other.ts")).toEqual([]);
  });

  it('支持 cd 改变相对路径基准、heredoc 正文忽略、临时目录放行', () => {
    expect(violations('cd src && echo hi > feature/ok.ts')).toEqual([]);
    expect(violations('cd src && echo hi > other.ts').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(
      violations("cat > src/other.ts <<'EOF'\nfoo > bar\nEOF").map((item) => item.display),
    ).toEqual(['src/other.ts']);
    expect(violations('echo hi > /dev/null 2>&1')).toEqual([]);
    expect(violations('echo hi > /tmp/out.txt')).toEqual([]);
    expect(violations('echo hi > /tmp/$OUT')).toEqual([]);
  });

  it('嵌套 shell、命令替换、动态路径与 git 工作树改写会被拦截', () => {
    expect(violations("sh -c 'echo hi > src/other.ts'").map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations('bash -lc "echo hi > src/other.ts"').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations("bash -ec 'echo hi > src/other.ts'").map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations('timeout 5 touch src/other.ts').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations('echo $(echo x > src/other.ts)').map((item) => item.display)).toEqual([
      'src/other.ts',
    ]);
    expect(violations('echo x > "$OUT"').map((item) => item.display)).toEqual(['动态路径 $OUT']);
    expect(violations('git checkout -- src/feature/a.ts')[0]?.source).toContain('git checkout');
    expect(violations('git status')).toEqual([]);
    expect(violations('git stash list')).toEqual([]);
    expect(violations('git stash show -p')).toEqual([]);
    expect(violations('git stash push -m wip')[0]?.source).toContain('git stash');
    expect(violations('git stash')[0]?.source).toContain('git stash');
    expect(
      violations('if true; then echo hi > src/other.ts; fi').map((item) => item.display),
    ).toEqual(['src/other.ts']);
    expect(violations('find . -name "*.tmp" -delete').map((item) => item.display)).toEqual(['.']);
    expect(violations('find src/feature -name "*.tmp" -delete')).toEqual([]);
    expect(violations('echo src/other.ts | xargs rm -f').map((item) => item.display)).toEqual([
      'xargs rm（动态输入无法校验写入路径）',
    ]);
  });

  it('子 shell 的 cd 不影响外层工作目录，且子 shell 内相对路径仍按切换后目录解析', () => {
    expect(violations('(cd src/feature; echo hi > a.ts)')).toEqual([]);
    expect(violations('(cd /tmp; true); touch forbidden.ts').map((item) => item.display)).toEqual([
      'forbidden.ts',
    ]);
  });
});

describe('shell write scope guard integration', () => {
  it('有活动 executor handoff 时预检拒绝职责外命令，职责内命令放行', () => {
    expect(() =>
      shellGuard.assertExecutorShellCommandAllowed({
        sessionId: EXEC_SESSION_ID,
        command: 'echo x > src/other.ts',
        workdir: workspaceRoot,
        workspaceRoot,
      }),
    ).toThrow(expect.objectContaining({ code: 'write_outside_owned_paths' }));
    expect(() =>
      shellGuard.assertExecutorShellCommandAllowed({
        sessionId: EXEC_SESSION_ID,
        command: 'echo x > src/feature/a.ts',
        workdir: workspaceRoot,
        workspaceRoot,
      }),
    ).not.toThrow();
  });

  it('bash preflight 接入 shell 写入边界；interactive_bash 在有 scope 时拒绝', async () => {
    await expect(
      bashTools.resolveBashPreflight({ command: 'echo x > src/other.ts' }, EXEC_SESSION_ID),
    ).rejects.toMatchObject({ code: 'write_outside_owned_paths' });
    await expect(
      bashTools.resolveBashPreflight({ command: 'echo x > src/feature/a.ts' }, EXEC_SESSION_ID),
    ).resolves.toBeTruthy();
    expect(() =>
      shellGuard.assertExecutorInteractiveShellAllowed({ sessionId: EXEC_SESSION_ID }),
    ).toThrow(expect.objectContaining({ code: 'write_outside_owned_paths' }));
  });

  it('无活动 handoff、已结束 handoff 或环境开关关闭时放行', () => {
    dbModule.sqliteRun("UPDATE handoff_records SET state = 'completed' WHERE id = 'h-shell-guard'");
    expect(() =>
      shellGuard.assertExecutorShellCommandAllowed({
        sessionId: EXEC_SESSION_ID,
        command: 'echo x > src/other.ts',
        workdir: workspaceRoot,
        workspaceRoot,
      }),
    ).not.toThrow();

    dbModule.sqliteRun("UPDATE handoff_records SET state = 'running' WHERE id = 'h-shell-guard'");
    process.env['OPENAWORK_DISABLE_OWNED_PATHS_GUARD'] = '1';
    expect(() =>
      shellGuard.assertExecutorShellCommandAllowed({
        sessionId: EXEC_SESSION_ID,
        command: 'echo x > src/other.ts',
        workdir: workspaceRoot,
        workspaceRoot,
      }),
    ).not.toThrow();
  });
});
