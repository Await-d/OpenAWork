import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type { ToolSandbox } from '../../tools/tool-sandbox.js';

/**
 * `lsp_diagnostics` 的工作区收窄回归测试。
 *
 * 背景：`LSPManager` 是网关**进程级单例**，`clients` 按被操作文件所在的最近
 * `package.json` 分根、且永不淘汰。不加收窄条件时，查询返回的是「本进程见过的
 * 所有项目」的诊断——实测中曾把隔壁仓库 AILinkMarket 的错误当成当前会话的
 * 问题报给模型。这里锁定两条不变量：
 *   1. 沙箱派发时把**会话工作区**注入 `workspaceRoot`（模型未显式指定时）；
 *   2. `filePath` 精确匹配，不再用 `endsWith` 命中另一个项目的同名文件。
 */
const mocks = vi.hoisted(() => ({
  diagnostics: vi.fn(
    async (_query?: { workspaceRoot?: string }) => ({}) as Record<string, unknown[]>,
  ),
  touchFile: vi.fn(async () => undefined),
}));

vi.mock('../../lsp/router.js', () => ({
  lspManager: { diagnostics: mocks.diagnostics, touchFile: mocks.touchFile },
}));

let db: typeof DbModule;
let sandbox: ToolSandbox;
let root: string;
let workspace: string;
let otherProject: string;
const USER_ID = 'lsp-diagnostics-user';
const SESSION_ID = 'lsp-diagnostics-session';

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'openawork-lsp-diagnostics-')));
  workspace = join(root, 'workspace');
  otherProject = join(root, 'other-project');
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(join(otherProject, 'src'), { recursive: true });
  await writeFile(join(workspace, 'src', 'index.ts'), 'export const value = 1;');
  await writeFile(join(otherProject, 'src', 'index.ts'), 'export const other = 1;');

  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  const { ToolSandbox: Sandbox } = await import('../../tools/tool-sandbox.js');
  const { gatewayLspDiagnosticsTool } = await import('../../tools/sandbox/context.js');
  sandbox = new Sandbox({ allowedTools: ['lsp_diagnostics'] });
  sandbox.register(gatewayLspDiagnosticsTool);

  db.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    `${USER_ID}@example.com`,
    'x',
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'LSP diagnostics scope', '{}', 'idle')`,
    [SESSION_ID, USER_ID],
  );
});

beforeEach(() => {
  mocks.diagnostics.mockClear();
  mocks.diagnostics.mockImplementation(async () => ({
    [join(workspace, 'src', 'index.ts')]: [{ severity: 'error', message: 'workspace error' }],
    [join(otherProject, 'src', 'index.ts')]: [
      { severity: 'error', message: 'other project error' },
    ],
  }));
  db.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
    JSON.stringify({ workingDirectory: workspace }),
    SESSION_ID,
  ]);
});

afterAll(async () => {
  await db?.closeDb();
  if (root) await rm(root, { recursive: true, force: true });
});

function runDiagnostics(rawInput: Record<string, unknown>) {
  return sandbox.execute(
    { toolCallId: 'lsp-diagnostics', toolName: 'lsp_diagnostics', rawInput },
    new AbortController().signal,
    SESSION_ID,
  );
}

describe('lsp_diagnostics 工作区收窄', () => {
  it('模型未指定 workspaceRoot 时注入会话工作区', async () => {
    const result = await runDiagnostics({});
    expect(result.isError, String(result.output)).toBe(false);
    expect(mocks.diagnostics).toHaveBeenCalledExactlyOnceWith({ workspaceRoot: workspace });
  });

  it('filePath 精确匹配，不命中另一个项目的同名文件', async () => {
    const result = await runDiagnostics({ filePath: 'src/index.ts' });
    expect(result.isError, String(result.output)).toBe(false);
    // mock 未做过滤（模拟 manager 的原始返回），因此这里能验证的是「按工作区根
    // 归一后的精确匹配」：只有 workspace 那一份被选中。
    expect(result.output).toEqual({
      [join(workspace, 'src', 'index.ts')]: [{ severity: 'error', message: 'workspace error' }],
    });
  });

  it('模型显式给出 workspaceRoot 时不被会话工作区覆盖', async () => {
    await runDiagnostics({ workspaceRoot: otherProject });
    expect(mocks.diagnostics).toHaveBeenCalledExactlyOnceWith({ workspaceRoot: otherProject });
  });

  it('会话未绑定工作区时不注入（保持既有全量语义）', async () => {
    db.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', ['{}', SESSION_ID]);
    await runDiagnostics({});
    expect(mocks.diagnostics).toHaveBeenCalledExactlyOnceWith({ workspaceRoot: undefined });
  });
});
