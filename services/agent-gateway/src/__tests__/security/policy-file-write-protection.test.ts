import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AstGrepToolsModule from '../../tools/ast-grep-tools.js';
import type * as PatchToolsModule from '../../tools/apply-patch-tools.js';
import type * as EditToolsModule from '../../tools/edit-tools.js';
import type * as MultiEditToolModule from '../../tools/multi-edit-tool.js';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';

const state = vi.hoisted(() => ({
  workspaceRoot: '',
  workingDirectory: '' as string | null,
}));

const mocks = vi.hoisted(() => ({
  sqliteAll: vi.fn(() => []),
  sqliteGet: vi.fn((query: string) => {
    if (query.includes('metadata_json, user_id')) {
      return {
        metadata_json: state.workingDirectory
          ? JSON.stringify({ workingDirectory: state.workingDirectory })
          : '{}',
        user_id: 'user-1',
      };
    }
    return undefined;
  }),
  sqliteRun: vi.fn(),
}));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ACCESS_RESTRICTED: false,
  get WORKSPACE_ROOT() {
    return state.workspaceRoot;
  },
  get WORKSPACE_ROOTS() {
    return [state.workspaceRoot];
  },
  sqliteAll: mocks.sqliteAll,
  sqliteGet: mocks.sqliteGet,
  sqliteRun: mocks.sqliteRun,
  sqliteRunWithRowId: vi.fn(() => 1),
}));

const SESSION_ID = 'session-policy';
/** `ToolDefinition.execute` 的第二个参数是必填 AbortSignal（不是可选）。 */
const TEST_SIGNAL = new AbortController().signal;

let workspaceRoot: string;
let workspaceTools: typeof WorkspaceToolsModule;
let editTools: typeof EditToolsModule;
let multiEditTool: typeof MultiEditToolModule;
let patchTools: typeof PatchToolsModule;
let astGrepTools: typeof AstGrepToolsModule;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-policy-workspace-'));
  state.workspaceRoot = workspaceRoot;
  workspaceTools = await import('../../tools/workspace-tools.js');
  editTools = await import('../../tools/edit-tools.js');
  multiEditTool = await import('../../tools/multi-edit-tool.js');
  patchTools = await import('../../tools/apply-patch-tools.js');
  astGrepTools = await import('../../tools/ast-grep-tools.js');
});

beforeEach(() => {
  state.workingDirectory = workspaceRoot;
  writeFileSync(join(workspaceRoot, '.agentignore'), '/deploy/\n', 'utf8');
  writeFileSync(join(workspaceRoot, '.openawork.permissions.json'), '{"rules":[]}', 'utf8');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** 断言错误消息是「策略文件」拒绝，而不是路径越界 / 审批 / 其他。 */
function expectPolicyDenial(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  expect(message).toContain('policy file');
  expect(message).toContain('自我提权');
}

describe('策略文件写保护：5 个写工具 + ast_grep_replace', () => {
  it('write 拒绝 .agentignore', async () => {
    await expect(
      workspaceTools.executeWriteTool(
        { path: join(workspaceRoot, '.agentignore'), content: '' },
        undefined,
        {
          sessionId: SESSION_ID,
        },
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('write 拒绝 .openawork.permissions.json', async () => {
    await expect(
      workspaceTools.executeWriteTool(
        { path: join(workspaceRoot, '.openawork.permissions.json'), content: '{"rules":[]}' },
        undefined,
        { sessionId: SESSION_ID },
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('workspace_create_directory 拒绝策略文件名', async () => {
    await expect(
      workspaceTools.executeWorkspaceCreateDirectory(
        { path: join(workspaceRoot, '.agentignore') },
        SESSION_ID,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('edit 拒绝 .agentignore', async () => {
    const tool = editTools.createEditTool(SESSION_ID, 'user-1', 'req-1');
    await expect(
      tool.execute(
        {
          filePath: join(workspaceRoot, '.agentignore'),
          oldString: 'a',
          newString: 'b',
          replaceAll: false,
        },
        TEST_SIGNAL,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('multi_edit 拒绝 .agentignore', async () => {
    const tool = multiEditTool.createMultiEditTool(SESSION_ID, 'user-1', 'req-1');
    await expect(
      tool.execute(
        {
          filePath: join(workspaceRoot, '.agentignore'),
          edits: [{ oldString: 'a', newString: 'b', replaceAll: false }],
        },
        TEST_SIGNAL,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('patch 拒绝删除 .agentignore', async () => {
    await expect(
      patchTools.executeApplyPatch(
        {
          patchText: ['*** Begin Patch', '*** Delete File: .agentignore', '*** End Patch'].join(
            '\n',
          ),
        },
        { sessionId: SESSION_ID },
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('ast_grep_replace 拒绝策略文件（守卫早于二进制调用）', async () => {
    await expect(
      astGrepTools.executeAstGrepReplace(
        {
          pattern: 'x',
          rewrite: 'y',
          lang: 'bash',
          paths: ['.agentignore'],
          globs: [],
          dryRun: false,
        },
        workspaceRoot,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('子目录下的 .openawork.permissions.json 同样被拒', async () => {
    const nested = join(workspaceRoot, 'packages', 'app');
    mkdirSync(nested, { recursive: true });
    const target = join(nested, '.openawork.permissions.json');
    writeFileSync(target, '{"rules":[]}', 'utf8');

    await expect(
      workspaceTools.executeWriteTool({ path: target, content: '{}' }, undefined, {
        sessionId: SESSION_ID,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('symlink 指向策略文件时同样被拒（realpath 判据）', async () => {
    const link = join(workspaceRoot, 'fake.txt');
    symlinkSync(join(workspaceRoot, '.agentignore'), link);

    await expect(
      workspaceTools.executeWriteTool({ path: link, content: '' }, undefined, {
        sessionId: SESSION_ID,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });
});

describe('策略文件写保护：不误伤', () => {
  it('.agentignore.bak 不被当作策略文件', async () => {
    const target = join(workspaceRoot, '.agentignore.bak');
    writeFileSync(target, 'backup\n', 'utf8');
    const result = await workspaceTools.executeWriteTool(
      { path: target, content: 'updated\n' },
      undefined,
      { sessionId: SESSION_ID },
    );
    expect(result.success).toBe(true);
    expect(result.after).toBe('updated\n');
  });

  it('.openAwork/tool-output 下的落盘文件仍可写', async () => {
    const dir = join(workspaceRoot, '.openAwork', 'tool-output');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'bash_123.txt');
    writeFileSync(target, 'output\n', 'utf8');
    const result = await workspaceTools.executeWriteTool(
      { path: target, content: 'rewritten\n' },
      undefined,
      { sessionId: SESSION_ID },
    );
    expect(result.success).toBe(true);
  });

  it('读 .agentignore 仍然成功（写保护不阻断读）', async () => {
    const result = await workspaceTools.executeReadTool(
      { path: join(workspaceRoot, '.agentignore') },
      SESSION_ID,
    );
    expect(result.content).toContain('/deploy/');
  });
});

/**
 * `workspace_review_revert` 曾漏掉策略文件判据（自查发现）。
 *
 * 它是最容易看走眼的一处：`assertWritableWorkspacePath(input.path, 'directory')` 校验的是
 * **工作区根**，真正落盘的是 `input.path` + `input.filePath`。缺了目标文件那一层判据，
 * agent 只要传 `filePath: '.agentignore'` 就能 `git restore` 回 HEAD，把用户收紧过的
 * 保护规则整段抹掉。路由版同一动作早已守卫，两条路径必须同口径。
 */
describe('workspace_review_revert 拒绝策略文件', () => {
  it('拒绝回退 .agentignore', async () => {
    await expect(
      workspaceTools.executeWorkspaceReviewRevert(
        { path: workspaceRoot, filePath: '.agentignore' },
        SESSION_ID,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('拒绝回退 .openawork.permissions.json', async () => {
    await expect(
      workspaceTools.executeWorkspaceReviewRevert(
        { path: workspaceRoot, filePath: '.openawork.permissions.json' },
        SESSION_ID,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expectPolicyDenial(error);
      return true;
    });
  });

  it('普通文件仍可回退（判据不误伤）', async () => {
    // 只断言「不是被策略文件判据拦下的」。**不能**写成 `rejects.not`：这条路径
    // 在非 git 目录里会正常 resolve（`git restore` 的成败取决于环境，不是判据），
    // 断言必须同时接受 resolve 与「因其它原因 reject」两种结局。
    const target = join(workspaceRoot, 'src', 'app.ts');
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    writeFileSync(target, 'const a = 1;\n', 'utf8');

    const outcome = await workspaceTools
      .executeWorkspaceReviewRevert({ path: workspaceRoot, filePath: 'src/app.ts' }, SESSION_ID)
      .then((value) => ({ kind: 'resolved' as const, value }))
      .catch((error: unknown) => ({ kind: 'rejected' as const, error }));

    if (outcome.kind === 'rejected') {
      const message =
        outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      expect(message).not.toContain('policy file');
      return;
    }
    expect(outcome.value.ok).toBe(true);
  });
});
