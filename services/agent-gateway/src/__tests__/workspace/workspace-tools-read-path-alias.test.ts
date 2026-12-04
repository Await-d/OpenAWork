import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pickToolPathInput, readToolPathInput } from '../../tools/tool-path-aliases.js';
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

const SESSION_ID = 'session-alias';

let workspaceRoot: string;
let outsideRoot: string;
let skillRoot: string;
let readTool: (typeof WorkspaceToolsModule)['readTool'];
let listTool: (typeof WorkspaceToolsModule)['listTool'];
let executeReadTool: (typeof WorkspaceToolsModule)['executeReadTool'];
let executeListTool: (typeof WorkspaceToolsModule)['executeListTool'];
let executeWriteTool: (typeof WorkspaceToolsModule)['executeWriteTool'];
let executeWorkspaceCreateDirectory: (typeof WorkspaceToolsModule)['executeWorkspaceCreateDirectory'];
let executeWorkspaceReviewStatus: (typeof WorkspaceToolsModule)['executeWorkspaceReviewStatus'];
let executeWorkspaceReviewRevert: (typeof WorkspaceToolsModule)['executeWorkspaceReviewRevert'];
let executeGrepTool: (typeof WorkspaceToolsModule)['executeGrepTool'];
let executeGlobTool: (typeof WorkspaceToolsModule)['executeGlobTool'];

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-wt-alias-workspace-'));
  outsideRoot = mkdtempSync(join(tmpdir(), 'openawork-wt-alias-outside-'));
  skillRoot = mkdtempSync(join(tmpdir(), 'openawork-wt-alias-skills-'));
  state.workspaceRoot = workspaceRoot;
  const tools = await import('../../tools/workspace-tools.js');
  readTool = tools.readTool;
  listTool = tools.listTool;
  executeReadTool = tools.executeReadTool;
  executeListTool = tools.executeListTool;
  executeWriteTool = tools.executeWriteTool;
  executeWorkspaceCreateDirectory = tools.executeWorkspaceCreateDirectory;
  executeWorkspaceReviewStatus = tools.executeWorkspaceReviewStatus;
  executeWorkspaceReviewRevert = tools.executeWorkspaceReviewRevert;
  executeGrepTool = tools.executeGrepTool;
  executeGlobTool = tools.executeGlobTool;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  // `outsideRoot` / `skillRoot` 都建在 `tmpdir()` 下，而 scratch 档默认放行 `/tmp`；
  // 关掉它，这些用例才真的在测「工作区之外」。
  vi.stubEnv('OPENAWORK_SCRATCH_ACCESS', 'off');
  state.workingDirectory = workspaceRoot;
  vi.stubEnv('OPENWORK_SKILLS_DIR', skillRoot);
});

describe('tool path aliases', () => {
  it('按 path > filePath > file_path 的优先级解析非空字符串', () => {
    expect(readToolPathInput({ path: '/a', filePath: '/b', file_path: '/c' })).toBe('/a');
    expect(readToolPathInput({ filePath: '/b', file_path: '/c' })).toBe('/b');
    expect(readToolPathInput({ file_path: '/c' })).toBe('/c');
  });

  it('忽略空白与非字符串取值', () => {
    expect(readToolPathInput({ path: '   ' })).toBeUndefined();
    expect(readToolPathInput({ path: 42, filePath: '' })).toBeUndefined();
    expect(readToolPathInput({ path: '  ', file_path: '/c' })).toBe('/c');
  });

  it('pickToolPathInput 在没有可用路径时抛错', () => {
    expect(pickToolPathInput({ file_path: '/c' })).toBe('/c');
    expect(() => pickToolPathInput({})).toThrow('Either path or filePath is required');
    expect(() => pickToolPathInput({ path: ' ' })).toThrow('Either path or filePath is required');
  });
});

describe('workspace read/list path alias schema', () => {
  it('read 接受 path | filePath | file_path，且三者全空时拒绝', () => {
    expect(readTool.inputSchema.safeParse({ file_path: '/tmp/a.txt' }).success).toBe(true);
    expect(readTool.inputSchema.safeParse({ filePath: '/tmp/a.txt' }).success).toBe(true);
    expect(readTool.inputSchema.safeParse({ path: '/tmp/a.txt' }).success).toBe(true);
    expect(readTool.inputSchema.safeParse({ path: '  ', file_path: '' }).success).toBe(false);
    expect(readTool.inputSchema.safeParse({}).success).toBe(false);
  });

  it('list 接受 file_path 并保留 depth 默认值', () => {
    const parsed = listTool.inputSchema.safeParse({ file_path: '/tmp' });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.depth).toBe(2);
    expect(listTool.inputSchema.safeParse({}).success).toBe(false);
  });
});

describe('workspace tools resolve file_path under the session workspace', () => {
  it('read 只带 file_path 且位于工作区内时成功读取', async () => {
    const filePath = join(workspaceRoot, 'inside.txt');
    writeFileSync(filePath, 'inside-content\n', 'utf8');

    const result = await executeReadTool({ file_path: filePath }, SESSION_ID);

    expect(result.path).toBe(filePath);
    expect(result.content).toBe('inside-content\n');
  });

  it('read 只带 file_path 且位于工作区外时被拒绝', async () => {
    const filePath = join(outsideRoot, 'outside.txt');
    writeFileSync(filePath, 'outside-content\n', 'utf8');

    await expect(executeReadTool({ file_path: filePath }, SESSION_ID)).rejects.toThrow(
      /outside current session workspace/,
    );
  });

  it('list 只带 file_path 且位于工作区外时被拒绝', async () => {
    await expect(executeListTool({ file_path: outsideRoot, depth: 1 }, SESSION_ID)).rejects.toThrow(
      /outside current session workspace/,
    );
  });

  it('path(工作区内) 与 file_path(工作区外) 同时存在时以 path 为准', async () => {
    const insidePath = join(workspaceRoot, 'precedence.txt');
    const outsidePath = join(outsideRoot, 'precedence.txt');
    writeFileSync(insidePath, 'inside-precedence\n', 'utf8');
    writeFileSync(outsidePath, 'outside-precedence\n', 'utf8');

    const result = await executeReadTool({ path: insidePath, file_path: outsidePath }, SESSION_ID);

    expect(result.path).toBe(insidePath);
    expect(result.content).toBe('inside-precedence\n');
  });

  it('path(工作区外) 与 file_path(工作区内) 同时存在时以 path 为准并拒绝', async () => {
    const insidePath = join(workspaceRoot, 'precedence-reverse.txt');
    const outsidePath = join(outsideRoot, 'precedence-reverse.txt');
    writeFileSync(insidePath, 'inside-precedence\n', 'utf8');
    writeFileSync(outsidePath, 'outside-precedence\n', 'utf8');

    await expect(
      executeReadTool({ path: outsidePath, file_path: insidePath }, SESSION_ID),
    ).rejects.toThrow(/outside current session workspace/);
  });

  /**
   * 目标不存在时**必须给出同目录的实际条目**（2026-12-02 排障）。
   *
   * 现场：模型把 `pages/seller/nodePayload.ts` 写成
   * `pages/seller/components/nodePayload.ts`，只差一个目录名。裸
   * `ENOENT: no such file or directory, stat '<path>'` 让模型没有任何线索可以
   * 自纠 —— 它只能原样重试或再猜一个路径，每次都要烧一整轮。
   *
   * 复用 `readDirectoryListing` 而不是自己 readdir：ignore 规则 / 排序 / `dir` /
   * `file` 前缀都在那一处收口，错误消息里的清单必须与 `read` 一个目录看到的一致。
   */
  it('read 目标不存在时列出同目录实际条目，供模型自纠路径', async () => {
    const directory = join(workspaceRoot, 'seller-components');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'nodePayload.tsx'), 'export {};\n', 'utf8');
    writeFileSync(join(directory, 'nodeFormSchema.ts'), 'export {};\n', 'utf8');

    const error = await executeReadTool(
      { path: join(directory, 'nodePayload.ts') },
      SESSION_ID,
    ).catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    // 目标路径必须留在消息里（用户/模型要能确认自己写的是哪个路径）。
    expect(message).toContain('nodePayload.ts');
    // 同目录的实际文件名必须可见 —— 这才是「可操作」的部分。
    expect(message).toContain('nodePayload.tsx');
    expect(message).toContain('nodeFormSchema.ts');
    // 且不能再是裸 ENOENT（那正是这条缺陷的形态）。
    expect(message).not.toContain('ENOENT');
  });

  it('read 父目录也不存在时给出明确说明，而不是裸 ENOENT', async () => {
    const error = await executeReadTool(
      { path: join(workspaceRoot, '__openawork_missing_dir__', 'x.ts') },
      SESSION_ID,
    ).catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('文件不存在');
    expect(message).toContain('其上级目录也不存在或不可读');
    expect(message).not.toContain('ENOENT');
  });

  /**
   * 2026-12-04 排障包现场：模型把 `tools.glob(...)` 的返回值 `No files found`
   * 直接当 filePath 传给 `read`。
   *
   * 只列父目录条目无法让它自纠 —— 清单里不可能有叫 `No files found` 的条目，
   * 模型只能继续猜一个路径。提示必须点名哨兵值本身。
   */
  it('read 收到 glob 的空结果哨兵时点名哨兵值，而不是列父目录条目', async () => {
    const error = await executeReadTool({ path: 'No files found' }, SESSION_ID).catch(
      (caught: unknown) => caught as Error,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    // 首行前缀必须保持：排障面板靠「文件不存在」归类，改掉会退回「需人工判断」。
    expect(message).toContain('文件不存在');
    expect(message).toContain('No files found');
    expect(message).toContain('不是路径');
    // 不能再给一份与问题无关的父目录清单（那正是这条缺陷的形态）。
    expect(message).not.toContain('同目录（');
  });

  /**
   * 哨兵检测必须只在「目标确实不存在」时生效。
   *
   * `stat` 成功就不会走到 `buildMissingTargetMessage`；这条钉住这个次序，避免
   * 以后有人把判断挪到 stat 之前，让一个合法文件名被当成工具返回值。
   */
  it('以哨兵文本开头的真实文件仍能正常读取', async () => {
    const filePath = join(workspaceRoot, 'No files found.log');
    writeFileSync(filePath, 'real content\n', 'utf8');

    const result = await executeReadTool({ path: filePath }, SESSION_ID);

    expect(result.path).toBe(filePath);
    expect(result.content).toBe('real content\n');
  });

  /**
   * `grep` 的 `path` 也可以是文件，模型同样可能把 glob 结果直接传进来。
   * 两个入口必须给同一份可操作提示，否则同一个错误会有两种可操作性。
   */
  it('grep 收到空结果哨兵时同样点名哨兵值', async () => {
    const error = await executeGrepTool(
      { pattern: 'anything', path: 'No files found', output_mode: 'content', head_limit: 0 },
      SESSION_ID,
    ).catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('路径不存在');
    expect(message).toContain('No files found');
    expect(message).toContain('不是路径');
  });

  it('read 目标存在时行为不变（辅助消息不干扰成功路径）', async () => {
    const filePath = join(workspaceRoot, 'normal-read.txt');
    writeFileSync(filePath, 'normal\n', 'utf8');

    const result = await executeReadTool({ path: filePath }, SESSION_ID);

    expect(result.path).toBe(filePath);
    expect(result.content).toBe('normal\n');
  });

  /**
   * `grep` 与 `read` 必须给出同一份「同目录实际条目」（2026-12-02 排障）。
   *
   * 现场：模型传了 PascalCase 的 `ChatRightPanel.tsx`，实际文件是
   * `chat-right-panel.tsx`。`read` 当时已能列出候选，`grep` 却只回一句裸
   * `ENOENT` —— 同一个错误、两个入口两种可操作性，模型只能再猜一次。
   */
  it('grep 目标不存在时列出同目录实际条目，供模型自纠路径', async () => {
    const directory = join(workspaceRoot, 'grep-panels');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'chat-right-panel.tsx'), 'export {};\n', 'utf8');

    const error = await executeGrepTool(
      {
        pattern: 'presentation',
        path: join(directory, 'ChatRightPanel.tsx'),
        output_mode: 'content',
        head_limit: 0,
      },
      SESSION_ID,
    ).catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    // 目标路径必须留在消息里（模型要能确认自己写的是哪个路径）。
    expect(message).toContain('路径不存在');
    expect(message).toContain('ChatRightPanel.tsx');
    // 候选必须来自真实目录内容 —— 这才是「可操作」的部分。
    expect(message).toContain('chat-right-panel.tsx');
    // 且不能再是裸 ENOENT（那正是这条缺陷的形态）。
    expect(message).not.toContain('ENOENT');
  });

  it('grep 父目录也不存在时给出明确说明，而不是裸 ENOENT', async () => {
    const error = await executeGrepTool(
      {
        pattern: 'x',
        path: join(workspaceRoot, '__openawork_missing_dir__', 'x.ts'),
        output_mode: 'content',
        head_limit: 0,
      },
      SESSION_ID,
    ).catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('路径不存在');
    expect(message).toContain('其上级目录也不存在或不可读');
    expect(message).not.toContain('ENOENT');
  });

  it('grep 目标存在时行为不变（辅助消息不干扰成功路径）', async () => {
    const filePath = join(workspaceRoot, 'normal-grep.txt');
    writeFileSync(filePath, 'alpha\nbeta\n', 'utf8');

    const result = await executeGrepTool(
      { pattern: 'beta', path: filePath, output_mode: 'content', head_limit: 0 },
      SESSION_ID,
    );

    expect(result).toContain('normal-grep.txt');
    expect(result).toContain('beta');
  });

  /**
   * `list` / `glob` 与 `read` / `grep` 共用 `assertDirectory`，因此必须拿到同一份
   * 「同目录实际条目」。它们原先直接冒泡裸 `ENOENT`，同一个错路径在四个工具上会
   * 得到两种可操作性 —— 模型只能靠反复猜。
   */
  it('glob / list 目标不存在时同样给出同目录实际条目', async () => {
    const directory = join(workspaceRoot, 'glob-panels');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'chat-right-panel.tsx'), 'export {};\n', 'utf8');

    const globError = await executeGlobTool(
      { pattern: '*.tsx', path: join(directory, 'ChatRightPanel') },
      SESSION_ID,
    ).catch((caught: unknown) => caught as Error);
    const listError = await executeListTool(
      { path: join(directory, 'ChatRightPanel'), depth: 1 },
      SESSION_ID,
    ).catch((caught: unknown) => caught as Error);

    for (const error of [globError, listError]) {
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('路径不存在');
      expect(message).toContain('chat-right-panel.tsx');
      expect(message).not.toContain('ENOENT');
    }
  });
});

describe('workspace tools skill resource boundary', () => {
  it('read/list 可读取会话工作区外的技能资源', async () => {
    const assetDir = join(skillRoot, 'templates');
    mkdirSync(assetDir, { recursive: true });
    const assetPath = join(assetDir, 'viewer.html');
    writeFileSync(assetPath, '<!doctype html>\n', 'utf8');

    const readResult = await executeReadTool({ file_path: assetPath }, SESSION_ID);
    expect(readResult.content).toBe('<!doctype html>\n');

    const rootListing = await executeListTool({ path: skillRoot, depth: 1 }, SESSION_ID);
    expect(rootListing.path).toBe(skillRoot);
    expect(rootListing.nodes.some((node) => node.name === 'templates')).toBe(true);
  });

  it('write 与 workspace_create_directory 对技能资源保持阻断', async () => {
    const assetPath = join(skillRoot, 'templates', 'viewer.html');

    await expect(
      executeWriteTool({ path: assetPath, content: 'overwrite' }, undefined, {
        sessionId: SESSION_ID,
      }),
    ).rejects.toThrow(/outside current session workspace/);

    await expect(
      executeWorkspaceCreateDirectory({ path: join(skillRoot, 'new-dir') }, SESSION_ID),
    ).rejects.toThrow(/outside current session workspace/);
  });

  it('workspace_review_status/revert 对技能资源保持严格，read/list 同路径仍可读', async () => {
    const assetDir = join(skillRoot, 'templates');
    mkdirSync(assetDir, { recursive: true });
    const assetPath = join(assetDir, 'viewer.html');
    writeFileSync(assetPath, '<!doctype html>\n', 'utf8');

    const readResult = await executeReadTool({ file_path: assetPath }, SESSION_ID);
    expect(readResult.content).toBe('<!doctype html>\n');
    const rootListing = await executeListTool({ path: skillRoot, depth: 1 }, SESSION_ID);
    expect(rootListing.path).toBe(skillRoot);

    await expect(executeWorkspaceReviewStatus({ path: skillRoot }, SESSION_ID)).rejects.toThrow(
      /outside current session workspace/,
    );
    await expect(
      executeWorkspaceReviewRevert(
        { path: skillRoot, filePath: 'templates/viewer.html' },
        SESSION_ID,
      ),
    ).rejects.toThrow(/outside current session workspace/);
  });
});
