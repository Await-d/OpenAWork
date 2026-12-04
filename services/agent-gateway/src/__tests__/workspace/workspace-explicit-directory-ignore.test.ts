import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';

/**
 * 「显式指定目录」与 `.gitignore` 的关系（用户可见行为）。
 *
 * 判据只有一条：**调用方点名了一个被 Git 排除的目录**时，该目录整棵子树跳过
 * `.gitignore`；其余情况（不传 path 搜工作区根、点名一个正常目录）保持既有过滤。
 *
 * 为什么不能放宽成「传了 path 就放开」：`list` 的 path 是必填项，按那个口径
 * `list <工作区根>` 会把 `dist/` / `temp/` 一并展开，`MAX_TREE_ENTRIES = 500` 的
 * 预算被构建产物吃光，真正的源码反而看不见。
 *
 * 为什么不能收紧成「任何情况都按 .gitignore」：模型被明确要求「看看 temp/ 里那个
 * 脚本」时，`grep` / `glob` / `list` 全返回空，它会据此断定文件不存在，进而重写一份
 * ——静默给出错误答案比报错更危险。
 */

const state = vi.hoisted(() => ({ workspaceRoot: '' }));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ACCESS_RESTRICTED: false,
  get WORKSPACE_ROOT() {
    return state.workspaceRoot;
  },
  get WORKSPACE_ROOTS() {
    return [state.workspaceRoot];
  },
  sqliteAll: vi.fn(() => []),
  sqliteGet: vi.fn(() => undefined),
  sqliteRun: vi.fn(),
  sqliteRunWithRowId: vi.fn(() => 1),
}));

let fixtureRoot: string;
let executeGlobTool: (typeof WorkspaceToolsModule)['executeGlobTool'];
let executeGrepTool: (typeof WorkspaceToolsModule)['executeGrepTool'];
let executeListTool: (typeof WorkspaceToolsModule)['executeListTool'];
let executeReadTool: (typeof WorkspaceToolsModule)['executeReadTool'];

function writeFixtureFile(relativePath: string, content: string): string {
  const filePath = join(fixtureRoot, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

/** `list` 返回的节点树里按名字取一层子节点（不递归，避免断言写得太宽）。 */
function childNames(nodes: Array<{ name: string }>): string[] {
  return nodes.map((node) => node.name);
}

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'openawork-explicit-dir-ignore-'));
  state.workspaceRoot = fixtureRoot;

  writeFixtureFile('.gitignore', ['temp/', 'dist/', 'src/generated/', ''].join('\n'));
  // `.agentignore` 是访问控制，不是搜索降噪：即使显式点名也必须拒绝。
  writeFixtureFile('.agentignore', ['secret/', ''].join('\n'));

  writeFixtureFile(join('temp', 'notes', 'keep.txt'), 'needle-temp\n');
  writeFixtureFile(join('dist', 'bundle.js'), 'needle-dist\n');
  writeFixtureFile(join('src', 'app.ts'), 'needle-src\n');
  writeFixtureFile(join('src', 'generated', 'out.js'), 'needle-generated\n');
  writeFixtureFile(join('secret', 'token.txt'), 'needle-secret\n');
  writeFixtureFile(join('plain', 'visible.txt'), 'needle-plain\n');
  // 正常目录里套一个被忽略的子目录：点名父目录时**不得**顺带放开它。
  writeFixtureFile(join('plain', 'temp', 'hidden.txt'), 'needle-plain-hidden\n');

  const tools = await import('../../tools/workspace-tools.js');
  executeGlobTool = tools.executeGlobTool;
  executeGrepTool = tools.executeGrepTool;
  executeListTool = tools.executeListTool;
  executeReadTool = tools.executeReadTool;
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('显式指定目录与 .gitignore', () => {
  it('不指定 path 搜索工作区根时仍按 .gitignore 过滤', async () => {
    const result = await executeGrepTool({
      pattern: 'needle',
      output_mode: 'content',
      head_limit: 0,
    });

    expect(result).toContain('app.ts');
    expect(result).not.toContain('keep.txt');
    expect(result).not.toContain('bundle.js');
    expect(result).not.toContain('out.js');
  });

  it('grep 点名被 Git 排除的目录时能搜到内容（含其子目录）', async () => {
    const result = await executeGrepTool({
      pattern: 'needle',
      path: join(fixtureRoot, 'temp'),
      output_mode: 'content',
      head_limit: 0,
    });

    // `temp/notes/keep.txt` 同时被 `temp/` 规则覆盖，整棵子树都应可见。
    expect(result).toContain('keep.txt');
    expect(result).toContain('needle-temp');
  });

  it('glob 点名被 Git 排除的目录时能列出文件', async () => {
    const result = await executeGlobTool({ pattern: '**/*.js', path: join(fixtureRoot, 'dist') });

    expect(result).toContain('bundle.js');
  });

  it('list 点名被 Git 排除的目录时能看到其子项', async () => {
    const result = await executeListTool({ path: join(fixtureRoot, 'temp'), depth: 2 });

    const temp = result.nodes[0];
    expect(temp?.name).toBe('notes');
    expect(childNames(temp?.children ?? [])).toContain('keep.txt');
  });

  it('read 列目录与 list 同口径', async () => {
    const result = await executeReadTool({ path: join(fixtureRoot, 'temp') });

    expect(result.content).toContain('dir notes');
  });

  it('点名一个未被忽略的目录时不放开其中的 .gitignore 子目录', async () => {
    const grepResult = await executeGrepTool({
      pattern: 'needle',
      path: join(fixtureRoot, 'src'),
      output_mode: 'content',
      head_limit: 0,
    });
    expect(grepResult).toContain('app.ts');
    expect(grepResult).not.toContain('out.js');

    const listResult = await executeListTool({ path: join(fixtureRoot, 'plain'), depth: 2 });
    const plain = listResult.nodes[0];
    expect(childNames(plain?.children ?? [])).not.toContain('temp');
  });

  it('list 工作区根不因「显式 path」而展开被忽略的目录', async () => {
    const result = await executeListTool({ path: fixtureRoot, depth: 2 });

    const names = childNames(result.nodes);
    expect(names).toContain('src');
    expect(names).toContain('plain');
    expect(names).not.toContain('temp');
    expect(names).not.toContain('dist');
  });

  it('显式点名被 .agentignore 拦截的目录仍然拒绝（访问控制不参与放宽）', async () => {
    await expect(
      executeGrepTool({
        pattern: 'needle',
        path: join(fixtureRoot, 'secret'),
        output_mode: 'content',
        head_limit: 0,
      }),
    ).rejects.toThrow();
  });
});
