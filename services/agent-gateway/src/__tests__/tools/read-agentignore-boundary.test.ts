import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';
import type * as WorkspaceSafetyModule from '../../workspace/workspace-safety.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-read-agentignore-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-read-agentignore-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'read-agentignore-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-read-agentignore';
const SESSION_ID = 'sess-read-agentignore';

let dbModule: typeof DbModule;
let workspaceTools: typeof WorkspaceToolsModule;
let workspaceSafety: typeof WorkspaceSafetyModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  workspaceTools = await import('../../tools/workspace-tools.js');
  workspaceSafety = await import('../../workspace/workspace-safety.js');

  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'read-agentignore@example.com',
  ]);
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', ?, 'idle')",
    [SESSION_ID, USER_ID, JSON.stringify({ workingDirectory: workspaceRoot })],
  );

  writeFileSync(join(workspaceRoot, '.agentignore'), '.agentdocs/workflow/old-plan.md\n', 'utf8');
  mkdirSync(join(workspaceRoot, '.agentdocs', 'workflow'), { recursive: true });
  writeFileSync(
    join(workspaceRoot, '.agentdocs', 'workflow', 'old-plan.md'),
    '# old plan\n',
    'utf8',
  );
  writeFileSync(join(workspaceRoot, '.env'), 'TOKEN=1\n', 'utf8');
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('read 工具 · .agentignore 排除策略与内置敏感边界', () => {
  it('显式读取被 .agentignore 排除的文档成功', async () => {
    workspaceSafety.__resetWorkspaceIgnoreRulesCacheForTest();
    const docPath = join(workspaceRoot, '.agentdocs', 'workflow', 'old-plan.md');
    const result = await workspaceTools.executeReadTool({ path: docPath }, SESSION_ID);
    expect(result.content).toContain('# old plan');
  });

  it('内置敏感模式仍拒绝读取', async () => {
    workspaceSafety.__resetWorkspaceIgnoreRulesCacheForTest();
    const envPath = join(workspaceRoot, '.env');
    await expect(workspaceTools.executeReadTool({ path: envPath }, SESSION_ID)).rejects.toThrow(
      /protected by agentignore rules/,
    );
  });
});
