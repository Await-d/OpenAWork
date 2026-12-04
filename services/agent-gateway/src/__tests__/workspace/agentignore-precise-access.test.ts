/**
 * 「忽略规则」的精确访问不变量（回归防护）。
 *
 * 背景：`@openAwork/agent-core` 的 ignore.ts 有两套语义——
 *   - `shouldIgnore`：搜索 / 上下文可见性，`.gitignore` 参与判定；
 *   - `shouldProtect`：精确读写，`.gitignore` **不**参与，只由内置敏感模式
 *     （`.env` / `*.db` / `node_modules/**` / `.git/**` 等）与 `.agentignore` 拒绝。
 *
 * 历史缺陷：`write` / `read` / `edit` 早已用 `shouldProtect`，但 `multi_edit`、
 * `patch`、`workspace_review_*`、渠道出站媒体读取、以及 HTTP 路由层的精确访问端点
 * 漏改成 `shouldIgnore` —— 于是同一个 `temp/` 下的文件「write 能写、multi_edit 说
 * 它被 agentignore 保护」，模型无路可走。这个文件把两件事钉住：
 *   1. 静态：精确访问点不得回退到 `shouldIgnore`（数量与位置都锁定）；
 *   2. 行为：`.gitignore` 忽略的路径四个工具都能读写，`.env` 一律拒绝。
 *
 * 如果确有**新的搜索类**调用需要 shouldIgnore，请同步更新下方期望值并在 PR 说明理由；
 * 直接改回 shouldIgnore 就是重演上面的缺陷。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MultiEditModule from '../../tools/multi-edit-tool.js';
import type * as PatchToolsModule from '../../tools/apply-patch-tools.js';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';

const state = vi.hoisted(() => ({
  workspaceRoot: '',
  workingDirectory: '' as string | null,
}));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ACCESS_RESTRICTED: false,
  get WORKSPACE_ROOT() {
    return state.workspaceRoot;
  },
  get WORKSPACE_ROOTS() {
    return [state.workspaceRoot];
  },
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
  sqliteRunWithRowId: vi.fn(() => 1),
}));

vi.mock('../../session/session-file-backup-store.js', () => ({
  captureBeforeWriteBackup: async () => undefined,
}));

vi.mock('../../tools/lsp-tools.js', async () => {
  const { z } = await import('zod');
  return { getPostWriteDiagnostics: async () => [], postWriteDiagnosticSchema: z.object({}) };
});

vi.mock('../../lsp/router.js', () => ({
  lspManager: { touchFile: async () => undefined },
}));

vi.mock('../../tools/post-write-formatter.js', () => ({
  formatFileAfterWrite: async () => undefined,
}));

vi.mock('../../tools/edit-tools.js', () => ({
  hasReadEvidenceForPath: () => true,
}));

vi.mock('../../tools/project-diagnostics.js', () => ({
  getProjectWideDiagnostics: async () => [],
}));

const SESSION_ID = 'session-precise-access';
const SRC_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function sourceOf(relativePath: string): string {
  return readFileSync(join(SRC_ROOT, relativePath), 'utf8');
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('静态守护：精确访问点只能走 shouldProtect', () => {
  it('routes/workspace.ts 的精确访问端点只走 shouldProtect', () => {
    const text = sourceOf('routes/workspace.ts');
    // validate / 文本读 / 二进制读 / delete / rename(旧+新) / review-diff / review-revert
    expect(countOf(text, 'defaultIgnoreManager.shouldProtect(')).toBe(11);
    // `defaultIgnoreManager.shouldIgnore` 在这里**一处真实调用都不该有**。
    // 树遍历刻意只按 `WORKSPACE_TREE_IGNORED_DIRS`（即 `node_modules`）剪枝：
    // `.gitignore` 表达的是「不进版本库」，不是「用户不该看见」，拿它当树的可见性
    // 判据会让 `dist/` / `temp/` / `deploy/` 这类目录凭空消失且界面毫无提示。
    //
    // 用**带参数**的正则匹配真实调用点：不带参数的那次出现在解释这条决策的注释里，
    // 按字面量计数会把注释也算进去，下次改注释就会误报。
    expect(text).not.toMatch(/defaultIgnoreManager\.shouldIgnore\([^)]/);
    // 端点自己的 ignoreRules 实例仍要过滤（那是用户显式配的、语义明确的那一份）。
    // 3 处：检索根的准入判定，以及显式 `@dir/` 前缀候选的两次比较（一次默认语义、
    // 一次 `explicit-directory`）——后者只放开 `.gitignore`，`.agentignore` 与
    // 内置敏感规则仍然生效，所以这里依然是「精确访问」的同一套闸门。
    expect(countOf(text, 'ignoreRules.shouldIgnore(')).toBe(3);
  });

  it('文件类工具不再用 shouldIgnore 做读写闸', () => {
    for (const relativePath of [
      'tools/multi-edit-tool.ts',
      'tools/apply-patch-tools.ts',
      'tools/channel-tool-runtime.ts',
    ]) {
      const text = sourceOf(relativePath);
      expect(countOf(text, 'shouldIgnore('), relativePath).toBe(0);
      expect(countOf(text, 'shouldProtect('), relativePath).toBe(1);
    }
  });

  it('workspace-tools.ts 读写闸 4 处、搜索/列表 6 处', () => {
    const text = sourceOf('tools/workspace-tools.ts');
    // assertAccessible / assertWritable / review-diff / review-revert（精确读写）
    // + 目录列举 readDirectoryListing / glob / grep 的**根准入**判定。
    // 后三处是「显式目录放宽」的必要配套：放宽只针对 `.gitignore`，若不在入口先
    // 用 `shouldProtect` 拦一道，`glob <被 .agentignore 保护的目录>` 会从搜索侧
    // 把内容漏出来，访问控制等于被搜索绕开。
    expect(countOf(text, 'shouldProtect(')).toBe(7);
    // 目录列举 / readTree / glob / grep / review 变更列表 + 显式目录范围的根判定
    expect(countOf(text, 'shouldIgnore(')).toBe(6);
  });
});

describe('行为：.gitignore 忽略的路径可读写，内置敏感路径仍拒绝', () => {
  let workspaceRoot: string;
  let workspaceTools: typeof WorkspaceToolsModule;
  let multiEditTools: typeof MultiEditModule;
  let patchTools: typeof PatchToolsModule;

  beforeAll(async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-precise-access-'));
    /** 关键前提：`temp/` 命中 `.gitignore`，即「不进版本库」的典型路径。 */
    writeFileSync(join(workspaceRoot, '.gitignore'), 'temp/\ndist/\n', 'utf8');
    mkdirSync(join(workspaceRoot, 'temp'), { recursive: true });
    state.workspaceRoot = workspaceRoot;
    workspaceTools = await import('../../tools/workspace-tools.js');
    multiEditTools = await import('../../tools/multi-edit-tool.js');
    patchTools = await import('../../tools/apply-patch-tools.js');
  });

  beforeEach(() => {
    state.workingDirectory = workspaceRoot;
  });

  it('write 能在 .gitignore 忽略的 temp/ 下创建文件', async () => {
    const target = join(workspaceRoot, 'temp', 'script.ts');
    await workspaceTools.executeWriteTool(
      { path: target, content: 'export const value = 1;\n' },
      undefined,
      { sessionId: SESSION_ID },
    );
    expect(readFileSync(target, 'utf8')).toContain('value = 1');
  });

  it('multi_edit 对同一文件给出与 write 一致的结论（回归点）', async () => {
    const target = join(workspaceRoot, 'temp', 'script.ts');
    writeFileSync(target, 'export const value = 1;\n', 'utf8');
    const tool = multiEditTools.createMultiEditTool(SESSION_ID, 'user-1', 'request-1');
    await tool.execute(
      {
        filePath: target,
        edits: [{ oldString: 'value = 1', newString: 'value = 2', replaceAll: false }],
      },
      new AbortController().signal,
    );
    expect(readFileSync(target, 'utf8')).toContain('value = 2');
  });

  it('patch 能在 .gitignore 忽略的 temp/ 下新增文件', async () => {
    await patchTools.executeApplyPatch(
      {
        patchText: '*** Begin Patch\n*** Add File: temp/patched.ts\n+hello\n*** End Patch',
      },
      { sessionId: SESSION_ID },
    );
    expect(readFileSync(join(workspaceRoot, 'temp', 'patched.ts'), 'utf8')).toContain('hello');
  });

  it('内置敏感路径对三个工具一律硬拒绝（.env 不被 .gitignore 放宽影响）', async () => {
    const envPath = join(workspaceRoot, '.env');
    await expect(
      workspaceTools.executeWriteTool({ path: envPath, content: 'TOKEN=1\n' }, undefined, {
        sessionId: SESSION_ID,
      }),
    ).rejects.toThrow(/agentignore/);

    const multiEdit = multiEditTools.createMultiEditTool(SESSION_ID, 'user-1', 'request-2');
    await expect(
      multiEdit.execute(
        { filePath: envPath, edits: [{ oldString: 'a', newString: 'b', replaceAll: false }] },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/agentignore/);

    await expect(
      patchTools.executeApplyPatch(
        { patchText: '*** Begin Patch\n*** Add File: .env\n+TOKEN=1\n*** End Patch' },
        { sessionId: SESSION_ID },
      ),
    ).rejects.toThrow(/agentignore/);
  });
});
