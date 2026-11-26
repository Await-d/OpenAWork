import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';

/**
 * 守的是 `write` 的创建语义：**父目录缺失不该是一条裸 ENOENT**。
 *
 * 缺陷现场：`write` 到 `packages/shared-ui/src/tools/diff/inline-diff.ts` 时，`diff/`
 * 尚未创建，旧实现直接 `fsp.stat(父目录)` 把 `ENOENT: no such file or directory,
 * stat '<父目录>'` 抛给错误面板——工具描述写着「不存在则创建」，实际却要求调用方
 * 先手动建整条目录链；模型拿到的错误里既没有「父目录」三个字，也没有补救动作。
 */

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

// 工具实现会在写后 fire-and-forget 地 touch LSP、并同步取一次诊断。真实 LSP 在单测里
// 既没有语言服务器可问，也可能拉起子进程（测试结束后仍在跑）。按项目既有做法
// （见 agentignore-precise-access.test.ts）把它们替身掉：本文件验证的是「父目录补齐」，
// 与 LSP 状态无关。
vi.mock('../../tools/lsp-tools.js', async () => {
  const { z } = await import('zod');
  return { getPostWriteDiagnostics: async () => [], postWriteDiagnosticSchema: z.object({}) };
});

vi.mock('../../lsp/router.js', () => ({
  lspManager: { touchFile: async () => undefined },
}));

const SESSION_ID = 'session-write-create';

let workspaceRoot: string;
let executeWriteTool: (typeof WorkspaceToolsModule)['executeWriteTool'];
let executeWorkspaceCreateDirectory: (typeof WorkspaceToolsModule)['executeWorkspaceCreateDirectory'];

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-write-create-parent-'));
  state.workspaceRoot = workspaceRoot;
  const tools = await import('../../tools/workspace-tools.js');
  executeWriteTool = tools.executeWriteTool;
  executeWorkspaceCreateDirectory = tools.executeWorkspaceCreateDirectory;
});

beforeEach(() => {
  state.workingDirectory = workspaceRoot;
});

describe('write 新建文件时补齐缺失的父目录', () => {
  it('多级父目录都不存在时自动创建并写入内容', async () => {
    const filePath = join(workspaceRoot, 'tools', 'diff', 'inline-diff.ts');

    const result = await executeWriteTool(
      { filePath, content: 'export const x = 1;\n' },
      undefined,
      {
        sessionId: SESSION_ID,
      },
    );

    expect(result.created).toBe(true);
    expect(result.path).toBe(filePath);
    expect(statSync(join(workspaceRoot, 'tools', 'diff')).isDirectory()).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toBe('export const x = 1;\n');
  });

  it('父目录已存在时新建文件同样成功（mkdir 幂等），不被误判成「已存在」', async () => {
    const parentPath = join(workspaceRoot, 'existing-dir');
    mkdirSync(parentPath, { recursive: true });
    const filePath = join(parentPath, 'fresh.ts');

    const result = await executeWriteTool({ filePath, content: 'fresh\n' }, undefined, {
      sessionId: SESSION_ID,
    });

    expect(result.created).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toBe('fresh\n');
  });

  it('父路径被文件占位时报「父目录不合法」，不静默写入', async () => {
    const blocker = join(workspaceRoot, 'blocker.ts');
    writeFileSync(blocker, 'occupied', 'utf8');

    await expect(
      executeWriteTool({ filePath: join(blocker, 'child.ts'), content: 'y' }, undefined, {
        sessionId: SESSION_ID,
      }),
    ).rejects.toThrow(/Parent directory is invalid/);
  });
});

describe('workspace_create_directory 的父目录错误可操作', () => {
  it('父目录不存在时给出提示而不是裸 ENOENT', async () => {
    await expect(
      executeWorkspaceCreateDirectory(
        { path: join(workspaceRoot, 'missing-parent', 'child') },
        SESSION_ID,
      ),
    ).rejects.toThrow(/Parent directory does not exist/);
  });
});
