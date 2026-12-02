import { promises as fsp, type Dirent, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { defaultIgnoreManager } from '@openAwork/agent-core';
import type { ToolDefinition } from '@openAwork/agent-core';
import { formatAgentIgnoreDenial } from '../workspace/agentignore-denial.js';
import type { FileBackupRef } from '@openAwork/shared';
import { z } from 'zod';
import { WORKSPACE_ROOT } from '../infra/db.js';
import { formatFileAfterWrite } from './post-write-formatter.js';
import {
  assertSessionWorkingDirectory,
  assertSessionWorkspacePath,
  ensureIgnoreRulesLoadedForPath,
} from '../workspace/workspace-safety.js';
import { buildFileDiff, fileDiffSchema } from './file-diff-format.js';
import {
  getWorkspaceReviewDiff,
  listWorkspaceReviewChanges,
  revertWorkspaceReviewPath,
  type WorkspaceReviewChange,
} from '../workspace/workspace-review.js';
import {
  assertWorkspacePathSupportedByCurrentHost,
  isPathWithinRoot,
  isWorkspaceAbsolutePath,
  resolveWorkspaceEntryPath,
  validateWorkspacePath,
  validateWorkspaceRelativePath,
} from '../workspace/workspace-paths.js';
import { lspManager } from '../lsp/router.js';
import { WORKSPACE_CORE_IGNORED_DIRS } from '../workspace/workspace-ignored-dirs.js';
import { getPostWriteDiagnostics, postWriteDiagnosticSchema } from './lsp-tools.js';
import { pickToolPathInput, readToolPathInput } from './tool-path-aliases.js';
import {
  DEFAULT_READ_LINE_LIMIT,
  MAX_READ_LINE_CHARS,
  MAX_READ_LINE_LIMIT,
} from './read-limits.js';

interface WorkspaceTreeNode {
  path: string;
  name: string;
  type: 'file' | 'directory';
  children?: WorkspaceTreeNode[];
}

// Must stay the CORE set (see workspace-ignored-dirs.ts): the file index's larger
// build-artifact set would hide `build/`, `out/`, `temp/` from the agent.
export const IGNORED_NAMES = WORKSPACE_CORE_IGNORED_DIRS;
export const MAX_TREE_ENTRIES = 500;
export const MAX_TREE_DEPTH = 4;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
// 行窗口的三个数字来自 `read-limits.ts`（模型可见 schema 与 run_code 注入值共用同一份）。
const READ_LINE_TRUNCATION_NOTICE = '...[line truncated]';
export const MAX_GLOB_MATCHES = 100;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;

// Internal time budgets kept below the externally enforced `ToolDefinition.timeout`
// (glob = 10000ms, grep = 15000ms; keep in sync). When exceeded, the walk stops
// gracefully and returns the matches collected so far plus a truncation notice.
// Without this, the registry/sandbox kills the walk with `ToolTimeoutError` and
// the model receives empty output. Exported so tests can pin `budget < timeout`.
export const GLOB_TIME_BUDGET_MS = 8000;
export const GREP_TIME_BUDGET_MS = 12000;
const TIME_BUDGET_TRUNCATION_NOTICE = '...[truncated: 已达时间预算，结果可能不完整]';

const optionalWorkspacePathSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
  z.string().min(1).optional(),
);

const workspaceTreeInputSchema = z
  .object({
    path: optionalWorkspacePathSchema,
    filePath: optionalWorkspacePathSchema,
    file_path: optionalWorkspacePathSchema,
    depth: z.number().int().min(1).max(MAX_TREE_DEPTH).default(2),
  })
  .superRefine((value, context) => {
    if (!readToolPathInput(value)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either path or filePath is required',
        path: ['path'],
      });
    }
  });

const workspaceTreeOutputSchema = z.object({
  path: z.string(),
  depth: z.number().int(),
  visitedEntries: z.number().int(),
  nodes: z.array(z.any()),
});

const workspaceReadFileInputSchema = z
  .object({
    path: optionalWorkspacePathSchema,
    filePath: optionalWorkspacePathSchema,
    file_path: optionalWorkspacePathSchema,
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(MAX_READ_LINE_LIMIT).optional(),
    // 「整篇读回」语义：同时关掉行数窗口与单行截断。读后要写回时必须用它，
    // 靠加大 limit 做不到（单行截断由 MAX_READ_LINE_CHARS 独立控制）。
    full: z.boolean().optional(),
  })
  .superRefine((value, context) => {
    if (!readToolPathInput(value)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either path or filePath is required',
        path: ['path'],
      });
    }
  });

const workspaceReadFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
  truncated: z.boolean(),
  lineStart: z.number().int().min(1).optional(),
  lineEnd: z.number().int().min(0).optional(),
  totalLines: z.number().int().min(0).optional(),
  byteLimitReached: z.boolean().optional(),
});

const globInputSchema = z.object({
  path: z.string().min(1).optional(),
  pattern: z.string().min(1),
});

const globOutputSchema = z.string();

const readInputSchema = workspaceReadFileInputSchema;
const readOutputSchema = workspaceReadFileOutputSchema;

const globToolInputSchema = globInputSchema;
const globToolOutputSchema = globOutputSchema;

const grepInputSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional(),
  include: z.string().min(1).optional(),
  output_mode: z
    .enum(['content', 'files_with_matches', 'count'])
    .optional()
    .default('files_with_matches'),
  head_limit: z.number().int().min(0).max(500).optional().default(0),
});
const grepOutputSchema = z.string();

const workspaceReviewChangeSchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  oldPath: z.string().optional(),
  linesAdded: z.number().int().optional(),
  linesDeleted: z.number().int().optional(),
});

const workspaceReviewStatusInputSchema = z.object({
  path: z.string().min(1),
});

const workspaceReviewStatusOutputSchema = z.object({
  path: z.string(),
  changes: z.array(workspaceReviewChangeSchema),
});

const workspaceReviewDiffInputSchema = z.object({
  path: z.string().min(1),
  filePath: z.string().min(1),
});

const workspaceReviewDiffOutputSchema = z.object({
  path: z.string(),
  filePath: z.string(),
  diff: z.string(),
});

const workspaceWriteFileInputSchema = z
  .object({
    path: optionalWorkspacePathSchema,
    filePath: optionalWorkspacePathSchema,
    content: z.string(),
  })
  .superRefine((value, context) => {
    if (!value.path && !value.filePath) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either path or filePath is required',
        path: ['path'],
      });
    }
  });

const workspaceWriteFileOutputSchema = z.object({
  after: z.string(),
  before: z.string(),
  created: z.boolean(),
  filediff: fileDiffSchema,
  success: z.literal(true),
  path: z.string(),
  bytes: z.number().int(),
  diagnostics: z.array(postWriteDiagnosticSchema).optional(),
});

const writeInputSchema = workspaceWriteFileInputSchema;
const writeOutputSchema = workspaceWriteFileOutputSchema;

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used via z.infer<typeof>
const workspaceCreateFileInputSchema = z.object({
  path: z.string().min(1),
  content: z.string().default(''),
});

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used via z.infer<typeof>
const workspaceCreateFileOutputSchema = z.object({
  after: z.string(),
  before: z.string(),
  created: z.boolean(),
  filediff: fileDiffSchema,
  success: z.literal(true),
  path: z.string(),
  bytes: z.number().int(),
  diagnostics: z.array(postWriteDiagnosticSchema).optional(),
});

const workspaceCreateDirectoryInputSchema = z.object({
  path: z.string().min(1),
});

const workspaceCreateDirectoryOutputSchema = z.object({
  success: z.literal(true),
  path: z.string(),
});

const workspaceReviewRevertInputSchema = z.object({
  path: z.string().min(1),
  filePath: z.string().min(1),
});

const workspaceReviewRevertOutputSchema = z.object({
  ok: z.literal(true),
  path: z.string(),
  filePath: z.string(),
});

function assertAccessibleWorkspacePath(
  path: string,
  target: 'directory' | 'file',
  sessionId?: string,
): string {
  // 有 sessionId 时：先经 assertSessionWorkspacePath（含未绑定盘符根改写 + 主机校验）。
  // 禁止在改写前对原始 path 做主机校验，否则 Windows 上 `/` 会在改写前直接炸掉。
  // 安全不变量：生产 read 路径不传 sessionId，故此处 allowSkillResourceRead 不生效；
  // 技能资源放行只由 tool-sandbox 的 READ_ONLY_WORKSPACE_TOOLS 承担，勿删该白名单。
  const safePath = sessionId
    ? assertSessionWorkspacePath({ path, sessionId, allowSkillResourceRead: true, access: 'read' })
    : resolveUnscopedWorkspacePath(path);
  if (!safePath) {
    throw new Error(`Forbidden workspace path: ${path}`);
  }

  // 精确访问（read / write）用 `shouldProtect`：`.gitignore` 只表达「不进版本库」，
  // 不构成读写禁止（`temp/` / `dist/` 这类目录必须可写可读，否则官方推荐的
  // 「写脚本再单行执行」补救路径无落点）。内置敏感模式仍硬拒绝。
  if (defaultIgnoreManager.shouldProtect(safePath)) {
    throw new Error(formatAgentIgnoreDenial(target, safePath));
  }

  return safePath;
}

function assertWritableWorkspacePath(
  path: string,
  target: 'directory' | 'file',
  sessionId?: string,
): string {
  const safePath = sessionId
    ? assertSessionWorkspacePath({ path, sessionId })
    : resolveUnscopedWorkspacePath(path);
  if (!safePath) {
    throw new Error(`Forbidden workspace path: ${path}`);
  }

  // 写语义同上：只用安全类规则判定（跳过 `.gitignore`）。
  if (defaultIgnoreManager.shouldProtect(safePath)) {
    throw new Error(formatAgentIgnoreDenial(target, safePath));
  }

  return safePath;
}

function assertSearchablePath(
  path: string,
  sessionId?: string,
  options?: { allowSkillResourceRead?: boolean },
): string {
  // 读语义断言：技能资源放宽由调用方按需打开（只读搜索类 `list`/`glob`/`grep`），
  // 只读查询 `workspace_review_status` / `workspace_review_diff` 共用它。
  // **写工具不得复用本函数**：`workspace_review_revert` 会修改文件，且它绕过
  // `tool-sandbox.ts` 的第一道 FILE_TOOLS 闸（早退分支），本函数曾是它唯一的路径
  // 闸——按读语义判定会让渠道的读放宽（allowReadHome / readablePathPrefixes）
  // 变成写授权。它已改用 `assertWritableWorkspacePath`。
  const safePath = sessionId
    ? assertSessionWorkspacePath({
        path,
        sessionId,
        ...(options?.allowSkillResourceRead === true ? { allowSkillResourceRead: true } : {}),
        access: 'read',
      })
    : resolveUnscopedWorkspacePath(path);
  if (!safePath) {
    throw new Error(`Forbidden workspace path: ${path}`);
  }

  return safePath;
}

/**
 * Direct tool callers may omit sessionId, but a relative path is still a
 * valid path in the process workspace. Resolve it against the configured
 * gateway workspace root before applying host and access checks. Absolute
 * paths retain the existing platform and allowlist validation behavior.
 */
function resolveUnscopedWorkspacePath(path: string): string | null {
  const effectivePath = isWorkspaceAbsolutePath(path)
    ? path
    : resolveWorkspaceEntryPath(path, WORKSPACE_ROOT);
  if (!effectivePath) {
    return null;
  }

  assertWorkspacePathSupportedByCurrentHost(effectivePath);
  return validateWorkspacePath(effectivePath);
}

function pickPathInput(input: { path?: string; filePath?: string; file_path?: string }): string {
  return pickToolPathInput(input);
}

async function assertDirectory(path: string): Promise<void> {
  const stat = await fsp.stat(path);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${path}`);
  }
}

async function assertFile(path: string): Promise<Stats> {
  const stat = await fsp.stat(path);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${path}`);
  }

  return stat;
}

/**
 * 新建文件前的父目录准备：**缺哪级补哪级**，而不是要求调用方先手动建整条目录链。
 *
 * 为什么必须在这里补：`write` 对外承诺「不存在则创建」，但原先只 `fsp.stat(parentPath)`
 * 探测父目录——父目录不存在时这个 stat 会把裸 errno 冒泡给上层错误面板
 * （`ENOENT: no such file or directory, stat '<父目录>'`）。对模型来说它既没说清是
 * **父目录**缺失、也没给出补救动作，只能靠猜着再调一次 `workspace_create_directory`；
 * 对用户来说则是一条「创建文件失败」的系统错误，而工具描述明明写着会自动创建。
 *
 * `mkdir recursive` 对已存在目录是幂等的；父路径被**文件**占位时 Node 抛
 * `EEXIST` / `ENOTDIR`，这时必须报「父目录不合法」而不是继续往下写。
 */
async function ensureParentDirectoryForCreate(parentPath: string): Promise<void> {
  try {
    await fsp.mkdir(parentPath, { recursive: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTDIR') {
      throw new Error(`Parent directory is invalid: ${parentPath}`);
    }

    throw error;
  }

  // `mkdir recursive` 成功即保证父目录存在；这里的复核只兜竞态（创建后被删除）与
  // 平台差异。stat 自身的失败一律归一成同一句话——helper 必须**没有**裸 errno 出口，
  // 否则「父目录问题」在极端时序下又会退回 `ENOENT: ... stat '<父目录>'`。
  const parentStat = await fsp.stat(parentPath).catch(() => null);
  if (!parentStat?.isDirectory()) {
    throw new Error(`Parent directory is invalid: ${parentPath}`);
  }
}

/**
 * 建目录前的父目录校验：`workspace_create_directory` 的语义是「仅当父目录已存在」。
 *
 * 语义保持严格，但错误必须可读——裸 `ENOENT` 对模型没有任何可操作性。
 */
async function assertExistingParentDirectory(parentPath: string): Promise<void> {
  const parentStat = await fsp.stat(parentPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // 不在这里自动建目录：`workspace_create_directory` 的既有语义就是「父目录须存在」，
      // 擅自递归创建会让「建错路径」变成静默落盘。但错误必须指向可操作的下一步。
      throw new Error(`Parent directory does not exist: ${parentPath}. 请先创建其上级目录。`);
    }

    throw error;
  });
  if (!parentStat.isDirectory()) {
    throw new Error(`Parent directory is invalid: ${parentPath}`);
  }
}

async function readDirectoryListing(path: string): Promise<string> {
  const entries = await fsp.readdir(path, { withFileTypes: true });
  return entries
    .filter((entry) => !IGNORED_NAMES.has(entry.name))
    .filter((entry) => !defaultIgnoreManager.shouldIgnore(join(path, entry.name)))
    .sort((left, right) => {
      if (left.isDirectory() === right.isDirectory()) {
        return left.name.localeCompare(right.name);
      }
      return left.isDirectory() ? -1 : 1;
    })
    .map((entry) => `${entry.isDirectory() ? 'dir' : 'file'} ${entry.name}`)
    .join('\n');
}

async function readTree(
  dirPath: string,
  depth: number,
  counter: { count: number },
): Promise<WorkspaceTreeNode[]> {
  if (depth <= 0 || counter.count >= MAX_TREE_ENTRIES) {
    return [];
  }

  let entries: Dirent[];
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const nodes: WorkspaceTreeNode[] = [];

  for (const entry of entries) {
    if (counter.count >= MAX_TREE_ENTRIES) {
      break;
    }

    if (IGNORED_NAMES.has(entry.name)) {
      continue;
    }

    const fullPath = join(dirPath, entry.name);
    if (defaultIgnoreManager.shouldIgnore(fullPath)) {
      continue;
    }

    counter.count += 1;
    const isDirectory = entry.isDirectory();
    const node: WorkspaceTreeNode = {
      path: fullPath,
      name: entry.name,
      type: isDirectory ? 'directory' : 'file',
    };

    if (isDirectory) {
      node.children = await readTree(fullPath, depth - 1, counter);
    }

    nodes.push(node);
  }

  return nodes.sort((left, right) => {
    if (left.type === right.type) {
      return left.name.localeCompare(right.name);
    }

    return left.type === 'directory' ? -1 : 1;
  });
}

function escapeRegex(text: string): string {
  return text.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
}

export function globPatternToRegex(pattern: string): RegExp {
  const normalizedPattern = pattern.replace(/\\/g, '/');
  let regex = '^';

  for (let index = 0; index < normalizedPattern.length; index += 1) {
    const current = normalizedPattern[index];
    if (!current) {
      continue;
    }

    if (current === '*') {
      const next = normalizedPattern[index + 1];
      const afterNext = normalizedPattern[index + 2];
      if (next === '*') {
        if (afterNext === '/') {
          regex += '(?:.*/)?';
          index += 2;
          continue;
        }

        regex += '.*';
        index += 1;
        continue;
      }

      regex += '[^/]*';
      continue;
    }

    if (current === '?') {
      regex += '[^/]';
      continue;
    }

    regex += escapeRegex(current);
  }

  regex += '$';
  return new RegExp(regex);
}

export function matchesGlobLikePath(
  pattern: string,
  patternRegex: RegExp,
  relativePath: string,
): boolean {
  if (patternRegex.test(relativePath)) {
    return true;
  }

  if (!pattern.includes('/') && !pattern.includes('\\')) {
    return patternRegex.test(basename(relativePath));
  }

  return false;
}

export function resolveWorkspaceReviewFilePath(rootPath: string, filePath: string): string {
  const normalizedRootPath = resolve(rootPath);
  const normalizedFilePath = filePath.trim();
  if (normalizedFilePath.length === 0) {
    throw new Error('filePath is required');
  }

  if (!isAbsolute(normalizedFilePath)) {
    const relativePath = validateWorkspaceRelativePath(normalizedRootPath, normalizedFilePath);
    if (!relativePath) {
      throw new Error(`Invalid filePath for workspace review: ${normalizedFilePath}`);
    }

    return relativePath;
  }

  const resolvedFilePath = resolve(normalizedFilePath);
  if (!isPathWithinRoot(resolvedFilePath, normalizedRootPath)) {
    throw new Error(`Invalid filePath for workspace review: ${normalizedFilePath}`);
  }

  return resolvedFilePath.slice(normalizedRootPath.length).replace(/^\//u, '');
}

async function runGlobTool(input: z.infer<typeof globToolInputSchema>) {
  const safePath = assertSearchablePath(input.path ?? WORKSPACE_ROOT, undefined, {
    allowSkillResourceRead: true,
  });
  await ensureIgnoreRulesLoadedForPath(safePath);
  await assertDirectory(safePath);
  const patternRegex = globPatternToRegex(input.pattern);
  const matches: string[] = [];
  const deadline = Date.now() + GLOB_TIME_BUDGET_MS;
  let budgetExceeded = false;

  async function walk(dirPath: string): Promise<void> {
    if (budgetExceeded || matches.length >= MAX_GLOB_MATCHES) {
      return;
    }

    let entries: Dirent[];
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (budgetExceeded || matches.length >= MAX_GLOB_MATCHES) {
        return;
      }

      if (IGNORED_NAMES.has(entry.name)) {
        continue;
      }

      const fullPath = join(dirPath, entry.name);
      if (!isPathWithinRoot(fullPath, safePath) || defaultIgnoreManager.shouldIgnore(fullPath)) {
        continue;
      }

      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const relativePath = fullPath
          .slice(safePath.length)
          .replace(/^\//u, '')
          .replace(/\\/g, '/');
        if (patternRegex.test(relativePath)) {
          matches.push(fullPath);
        }
      }

      // Checked after each processed entry (never before the first one) so the
      // walk always keeps the partial matches it already collected.
      if (Date.now() >= deadline) {
        budgetExceeded = true;
        return;
      }
    }
  }

  await walk(safePath);

  if (matches.length === 0) {
    return budgetExceeded ? `No files found\n${TIME_BUDGET_TRUNCATION_NOTICE}` : 'No files found';
  }
  const result = matches.join('\n');
  return budgetExceeded ? `${result}\n${TIME_BUDGET_TRUNCATION_NOTICE}` : result;
}

function createGrepMatcher(pattern: string): RegExp {
  const caseInsensitivePrefix = '(?i)';
  const ignoreCase = pattern.startsWith(caseInsensitivePrefix);
  const source = ignoreCase ? pattern.slice(caseInsensitivePrefix.length) : pattern;
  return new RegExp(source, ignoreCase ? 'i' : undefined);
}

async function runCanonicalGrep(input: z.infer<typeof grepInputSchema>) {
  const safePath = assertSearchablePath(input.path ?? WORKSPACE_ROOT, undefined, {
    allowSkillResourceRead: true,
  });
  await ensureIgnoreRulesLoadedForPath(safePath);
  const targetStat = await fsp.stat(safePath);
  const matcher = createGrepMatcher(input.pattern);
  const includeRegex = input.include ? globPatternToRegex(input.include) : null;
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const counts = new Map<string, number>();
  const deadline = Date.now() + GREP_TIME_BUDGET_MS;
  let budgetExceeded = false;

  const searchRoot = targetStat.isDirectory() ? safePath : dirname(safePath);

  async function searchFile(fullPath: string): Promise<void> {
    const relativePath = fullPath.slice(searchRoot.length).replace(/^\//u, '').replace(/\\/g, '/');
    if (includeRegex && !matchesGlobLikePath(input.include ?? '', includeRegex, relativePath)) {
      return;
    }
    let stat: Stats;
    try {
      stat = await fsp.stat(fullPath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) {
      return;
    }
    let content: string;
    try {
      content = await fsp.readFile(fullPath, 'utf8');
    } catch {
      return;
    }
    const lines = content.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const text = lines[index] ?? '';
      if (!matcher.test(text)) {
        continue;
      }
      counts.set(fullPath, (counts.get(fullPath) ?? 0) + 1);
      if (input.output_mode === 'count') {
        continue;
      }
      matches.push({ path: fullPath, line: index + 1, text: text.trim() });
      if (input.head_limit > 0 && matches.length >= input.head_limit) {
        return;
      }
    }
  }

  async function searchDirectory(dirPath: string): Promise<void> {
    if (budgetExceeded) {
      return;
    }

    let entries: Dirent[];
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (budgetExceeded) {
        return;
      }
      if (
        input.head_limit > 0 &&
        input.output_mode !== 'count' &&
        matches.length >= input.head_limit
      ) {
        return;
      }
      if (IGNORED_NAMES.has(entry.name)) {
        continue;
      }
      const fullPath = join(dirPath, entry.name);
      if (defaultIgnoreManager.shouldIgnore(fullPath)) {
        continue;
      }
      if (entry.isDirectory()) {
        await searchDirectory(fullPath);
      } else if (entry.isFile()) {
        await searchFile(fullPath);
        if (
          input.head_limit > 0 &&
          input.output_mode !== 'count' &&
          matches.length >= input.head_limit
        ) {
          return;
        }
      }
      // Checked after each processed entry (never before the first one) so the
      // walk always keeps the partial matches it already collected.
      if (Date.now() >= deadline) {
        budgetExceeded = true;
        return;
      }
    }
  }

  if (targetStat.isDirectory()) {
    await searchDirectory(safePath);
  } else if (targetStat.isFile()) {
    await searchFile(safePath);
  } else {
    throw new Error(`Path is neither a file nor a directory: ${safePath}`);
  }
  const withTimeBudgetNotice = (output: string): string =>
    budgetExceeded ? `${output}\n${TIME_BUDGET_TRUNCATION_NOTICE}` : output;
  if (input.output_mode === 'count') {
    if (counts.size === 0) {
      return withTimeBudgetNotice('No files found');
    }
    return withTimeBudgetNotice(
      [...counts.entries()].map(([filePath, count]) => `${filePath}: ${count}`).join('\n'),
    );
  }
  if (input.output_mode === 'files_with_matches') {
    const files = [...new Set(matches.map((match) => match.path))];
    return withTimeBudgetNotice(files.length > 0 ? files.join('\n') : 'No files found');
  }
  return withTimeBudgetNotice(
    matches.length > 0
      ? matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join('\n')
      : 'No files found',
  );
}

function resolveSearchRoot(path: string | undefined, sessionId?: string): string {
  if (path) {
    return assertSearchablePath(path, sessionId, { allowSkillResourceRead: true });
  }
  if (sessionId) {
    // 有会话时：已绑定用会话路径；未绑定由 assertSessionWorkingDirectory
    // 回退到桌面端默认目录。禁止落到盘符根。
    return assertSearchablePath(assertSessionWorkingDirectory(sessionId), sessionId, {
      allowSkillResourceRead: true,
    });
  }
  return assertSearchablePath(WORKSPACE_ROOT, undefined, { allowSkillResourceRead: true });
}

function sanitizeReviewChanges(changes: WorkspaceReviewChange[]) {
  return changes.filter((change) => !defaultIgnoreManager.shouldIgnore(join('/', change.path)));
}

export const listTool: ToolDefinition<
  typeof workspaceTreeInputSchema,
  typeof workspaceTreeOutputSchema
> = {
  name: 'list',
  description:
    '列出工作区路径下的文件与目录。读取文件前先用它检视目录结构。必填 JSON：{"path":"<绝对工作区路径>","depth":2}。未绑定工作区时请省略猜测路径，使用当前会话可用的工作目录。',
  inputSchema: workspaceTreeInputSchema,
  outputSchema: workspaceTreeOutputSchema,
  timeout: 10000,
  execute: async (input) => {
    const safePath = assertSearchablePath(pickToolPathInput(input), undefined, {
      allowSkillResourceRead: true,
    });
    await assertDirectory(safePath);
    const counter = { count: 0 };
    const nodes = await readTree(safePath, input.depth, counter);
    return {
      path: safePath,
      depth: input.depth,
      visitedEntries: counter.count,
      nodes,
    };
  },
};

export async function executeListTool(
  input: z.infer<typeof workspaceTreeInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof workspaceTreeOutputSchema>> {
  const safePath = assertSearchablePath(pickToolPathInput(input), sessionId, {
    allowSkillResourceRead: true,
  });
  await assertDirectory(safePath);
  const counter = { count: 0 };
  const nodes = await readTree(safePath, input.depth, counter);
  return {
    path: safePath,
    depth: input.depth,
    visitedEntries: counter.count,
    nodes,
  };
}

export function applyLineWindow(
  rawContent: string,
  byteLimitReached: boolean,
  input: { offset?: number; limit?: number; full?: boolean },
): {
  content: string;
  truncated: boolean;
  lineStart: number;
  lineEnd: number;
  totalLines: number;
  byteLimitReached: boolean;
} {
  const lines = rawContent.split(/\r?\n/);
  const totalLines = lines.length;
  // `full` = 「整篇读回」：优先于 offset / limit，**并同时关掉单行截断**。
  // 只关行数不关单行，得到的是「行数全了、但某一行被切成两半」—— 调用方
  // （run_code）拿到它写回，文件看起来完整而实际已损坏，比整段缺失更难发现。
  const full = input.full === true;
  const offset = full ? 1 : (input.offset ?? 1);
  const limit = full ? totalLines : (input.limit ?? DEFAULT_READ_LINE_LIMIT);
  const sliceStart = Math.max(0, offset - 1);
  const sliceEnd = Math.min(totalLines, sliceStart + limit);
  const selected = lines.slice(sliceStart, sliceEnd).map((line) => {
    if (full || line.length <= MAX_READ_LINE_CHARS) {
      return line;
    }
    return line.slice(0, MAX_READ_LINE_CHARS) + READ_LINE_TRUNCATION_NOTICE;
  });
  const lineStart =
    selected.length > 0 ? sliceStart + 1 : totalLines === 0 ? 1 : Math.min(offset, totalLines);
  const lineEnd =
    selected.length > 0 ? sliceStart + selected.length : totalLines === 0 ? 0 : totalLines;
  const truncated = byteLimitReached || sliceEnd < totalLines || sliceStart > 0;
  return {
    content: selected.join('\n'),
    truncated,
    lineStart,
    lineEnd,
    totalLines,
    byteLimitReached,
  };
}

async function readWorkspaceFileWithWindow(
  safePath: string,
  input: { offset?: number; limit?: number },
): Promise<z.infer<typeof workspaceReadFileOutputSchema>> {
  const stat = await assertFile(safePath);
  const byteLimitReached = stat.size > MAX_FILE_BYTES;
  const fd = await fsp.open(safePath, 'r');
  let raw: string;
  try {
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_FILE_BYTES));
    if (buffer.length > 0) {
      await fd.read(buffer, 0, buffer.length, 0);
    }
    raw = buffer.toString('utf8');
  } finally {
    await fd.close();
  }

  const window = applyLineWindow(raw, byteLimitReached, input);
  lspManager.touchFile(safePath, false).catch((_e: unknown) => undefined);
  return {
    path: safePath,
    content: window.content,
    truncated: window.truncated,
    lineStart: window.lineStart,
    lineEnd: window.lineEnd,
    totalLines: window.totalLines,
    byteLimitReached: window.byteLimitReached,
  };
}

export const readTool: ToolDefinition<typeof readInputSchema, typeof readOutputSchema> = {
  name: 'read',
  description: `从工作区读取 UTF-8 文本文件（或列出目录）。支持 offset（1-基起始行号）与 limit（最多行数，默认 ${DEFAULT_READ_LINE_LIMIT}）以分页读取大文件；超过 ${MAX_READ_LINE_CHARS} 字符的行会被截断。**要整篇读回（尤其是读完还要写回）请传 \`full: true\` —— 它同时关掉行数窗口与单行截断，靠加大 limit 做不到。结果必须看 \`truncated\` / \`lineEnd\` / \`totalLines\`：truncated 为 true 时 content 不是全文，直接写回会丢掉其余内容。** 需要先检视目录再选文件时，请先调 list。`,
  inputSchema: readInputSchema,
  outputSchema: readOutputSchema,
  timeout: 10000,
  execute: async (input) => {
    return executeReadTool(input);
  },
};

/**
 * `read` 目标不存在时，错误消息里最多列多少个同目录条目。
 *
 * 20 是「足够让模型认出自己写错哪个词」与「不把错误消息本身变成一屏文件列表」
 * 之间的取舍：真实目录动辄几百个文件，全列出来只会把关键信息（目标路径）挤出视野。
 */
const MAX_MISSING_READ_TARGET_LISTING = 20;

/**
 * `read` 目标不存在时的错误消息：**必须给出同目录的实际条目**。
 *
 * 裸 `ENOENT: no such file or directory, stat '<path>'` 对模型没有可操作性 ——
 * 它只能原样重试，或凭猜测再写一个路径。现场（2026-12-02 排障）：模型把
 * `pages/seller/nodePayload.ts` 写成 `pages/seller/components/nodePayload.ts`，
 * 一个目录名之差，错误消息里却没有任何线索可以让它自纠。
 *
 * 复用 `readDirectoryListing` 而不是自己 `readdir`：ignore 规则、排序、目录标记
 * （`dir` / `file` 前缀）都已在那一处收口。各写一份迟早会出现「read 一个目录看不
 * 到某个文件、错误提示却把它列出来」这种自相矛盾。
 *
 * 列目录失败（父目录也不存在 / 权限不足）时退回一句无候选的说明，**不得**让
 * 这个辅助函数自己抛错盖掉原始的「文件不存在」语义。
 */
async function buildMissingReadTargetMessage(safePath: string): Promise<string> {
  const parent = dirname(safePath);
  const listing = await readDirectoryListing(parent).catch(() => null);
  if (listing === null) {
    return [
      `文件不存在：${safePath}`,
      '（其上级目录也不存在或不可读。）',
      '请先用 glob 或 grep 确认实际路径，再调用 read。',
    ].join('');
  }
  const entries = listing.length === 0 ? [] : listing.split('\n');
  const shown = entries.slice(0, MAX_MISSING_READ_TARGET_LISTING);
  const rest = entries.length - shown.length;
  const suffix =
    shown.length === 0
      ? `同目录（${parent}）下没有可读文件。`
      : [`同目录（${parent}）下有：`, ...shown, ...(rest > 0 ? [`…另有 ${rest} 项`] : [])].join(
          '\n',
        );
  return [
    `文件不存在：${safePath}`,
    suffix,
    '请按上面的实际条目改正路径，或用 glob / grep 定位目标文件。',
  ].join('\n');
}

export async function executeReadTool(
  input: z.infer<typeof readInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof readOutputSchema>> {
  const safePath = assertAccessibleWorkspacePath(pickPathInput(input), 'file', sessionId);
  await ensureIgnoreRulesLoadedForPath(safePath);
  const stat = await fsp.stat(safePath).catch(async (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    // `ENOTDIR` 与 `ENOENT` 对调用方是同一件事：目标不存在（路径中间某一级是
    // 文件时 Node 报 ENOTDIR）。两者都走「给出同目录实际条目」的同一份消息。
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(await buildMissingReadTargetMessage(safePath));
    }
    throw error;
  });
  if (stat.isDirectory()) {
    const listing = await readDirectoryListing(safePath);
    const window = applyLineWindow(listing, false, input);
    return {
      path: safePath,
      content: window.content,
      truncated: window.truncated,
      lineStart: window.lineStart,
      lineEnd: window.lineEnd,
      totalLines: window.totalLines,
      byteLimitReached: window.byteLimitReached,
    };
  }
  return readWorkspaceFileWithWindow(safePath, input);
}

export const globTool: ToolDefinition<typeof globToolInputSchema, typeof globToolOutputSchema> = {
  name: 'glob',
  // NOTE: keep in sync with `timeout` below — this used to say "60s" while
  // the actual ToolDefinition.timeout was 10000ms.
  description: '快速文件 glob 模式匹配（带安全限制：10s 超时、最多 100 个文件）。',
  inputSchema: globToolInputSchema,
  outputSchema: globToolOutputSchema,
  timeout: 10000,
  execute: async (input) => executeGlobTool(input),
};

export const grepTool: ToolDefinition<typeof grepInputSchema, typeof grepOutputSchema> = {
  name: 'grep',
  // NOTE: keep in sync with `timeout` below — this used to say "60s 超时、
  // 输出上限 256KB", but the real timeout is 15000ms and output truncation
  // is handled post-execution by tool-output-truncator.ts's
  // truncateToolOutput() using DEFAULT_MAX_CHARS (50k chars in the model
  // view; the full result stays retrievable via read_tool_output), not a
  // fixed 256KB byte cap.
  description:
    '快速内容搜索工具（带安全限制：15s 超时、模型可见输出自动截断到约 5 万字符，超限部分仍保存在本会话可用 read_tool_output 取回）。',
  inputSchema: grepInputSchema,
  outputSchema: grepOutputSchema,
  timeout: 15000,
  execute: async (input) => executeGrepTool(input),
};

export async function executeGlobTool(
  input: z.infer<typeof globToolInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof globToolOutputSchema>> {
  const safePath = resolveSearchRoot(input.path, sessionId);
  return runGlobTool({ ...input, path: safePath });
}

export async function executeGrepTool(
  input: z.infer<typeof grepInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof grepOutputSchema>> {
  const safePath = resolveSearchRoot(input.path, sessionId);
  return runCanonicalGrep({ ...input, path: safePath });
}

export const workspaceReviewStatusTool: ToolDefinition<
  typeof workspaceReviewStatusInputSchema,
  typeof workspaceReviewStatusOutputSchema
> = {
  name: 'workspace_review_status',
  description: '列出工作区根目录的 git 工作树变更，包含新增、修改、删除与重命名的文件。',
  inputSchema: workspaceReviewStatusInputSchema,
  outputSchema: workspaceReviewStatusOutputSchema,
  timeout: 10000,
  execute: async (input) => executeWorkspaceReviewStatus(input),
};

export async function executeWorkspaceReviewStatus(
  input: z.infer<typeof workspaceReviewStatusInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof workspaceReviewStatusOutputSchema>> {
  const safePath = assertSearchablePath(input.path, sessionId);
  await ensureIgnoreRulesLoadedForPath(safePath);
  await assertDirectory(safePath);
  const changes = await listWorkspaceReviewChanges(safePath);
  return {
    path: safePath,
    changes: sanitizeReviewChanges(changes),
  };
}

export const workspaceReviewDiffTool: ToolDefinition<
  typeof workspaceReviewDiffInputSchema,
  typeof workspaceReviewDiffOutputSchema
> = {
  name: 'workspace_review_diff',
  description: '读取工作区根目录下某个变更文件的 git diff。',
  inputSchema: workspaceReviewDiffInputSchema,
  outputSchema: workspaceReviewDiffOutputSchema,
  timeout: 10000,
  execute: async (input) => executeWorkspaceReviewDiff(input),
};

export async function executeWorkspaceReviewDiff(
  input: z.infer<typeof workspaceReviewDiffInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof workspaceReviewDiffOutputSchema>> {
  const safePath = assertSearchablePath(input.path, sessionId);
  await ensureIgnoreRulesLoadedForPath(safePath);
  await assertDirectory(safePath);
  const relativeFilePath = resolveWorkspaceReviewFilePath(safePath, input.filePath);
  const absoluteFilePath = join(safePath, relativeFilePath);
  // 精确访问单文件用 `shouldProtect`：`.gitignore` 只表达「不进版本库」，
  // 不构成读写禁止（`temp/` / `dist/` 下的文件必须可读可写，否则官方推荐的
  // 「写脚本到 temp/ 再单行执行」补救路径没有落点）。内置敏感模式仍硬拒绝。
  if (defaultIgnoreManager.shouldProtect(absoluteFilePath)) {
    throw new Error(formatAgentIgnoreDenial('file', absoluteFilePath));
  }

  const diff = await getWorkspaceReviewDiff(safePath, relativeFilePath);
  return {
    path: safePath,
    filePath: relativeFilePath,
    diff,
  };
}

export async function executeWorkspaceWriteFile(
  input: z.infer<typeof workspaceWriteFileInputSchema>,
  options?: {
    beforeWriteBackup?: (input: {
      content: string;
      filePath: string;
    }) => Promise<FileBackupRef | undefined>;
    sessionId?: string;
    workspaceRoot?: string;
  },
): Promise<z.infer<typeof workspaceWriteFileOutputSchema>> {
  const safePath = assertWritableWorkspacePath(pickPathInput(input), 'file', options?.sessionId);
  await ensureIgnoreRulesLoadedForPath(safePath);
  await assertFile(safePath);
  const previousContent = await fsp.readFile(safePath, 'utf8');
  const backupBeforeRef = options?.beforeWriteBackup
    ? await options.beforeWriteBackup({
        filePath: safePath,
        content: previousContent,
      })
    : undefined;
  await fsp.writeFile(safePath, input.content, 'utf8');
  // 写后 format 的根目录：显式 workspaceRoot > 会话路径（含未绑定桌面回退）> 全局 WORKSPACE_ROOT。
  // 已绑定会话不会被改写；未绑定会话通过 assertSessionWorkingDirectory 落到桌面端默认目录。
  const effectiveRoot =
    options?.workspaceRoot ??
    (options?.sessionId ? assertSessionWorkingDirectory(options.sessionId) : null) ??
    WORKSPACE_ROOT;
  if (effectiveRoot) {
    await formatFileAfterWrite(safePath, effectiveRoot).catch((_e: unknown) => undefined);
  }
  lspManager.touchFile(safePath, true).catch((_e: unknown) => undefined);
  const diagnostics = await getPostWriteDiagnostics([safePath]);
  return {
    before: previousContent,
    after: input.content,
    created: false,
    filediff: {
      ...buildFileDiff({ file: safePath, before: previousContent, after: input.content }),
      ...(backupBeforeRef ? { backupBeforeRef } : {}),
    },
    success: true,
    path: safePath,
    bytes: Buffer.byteLength(input.content, 'utf8'),
    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
  };
}

export const writeTool: ToolDefinition<typeof writeInputSchema, typeof writeOutputSchema> = {
  name: 'write',
  description:
    '向工作区文件写入 UTF-8 文本：不存在则创建，已存在则覆盖。修改现有内容前请先读文件。',
  inputSchema: writeInputSchema,
  outputSchema: writeOutputSchema,
  timeout: 10000,
  execute: async (input, signal) => {
    return executeWriteTool(input, signal);
  },
};

export async function executeWriteTool(
  input: z.infer<typeof writeInputSchema>,
  _signal: AbortSignal | undefined,
  options?: {
    beforeWriteBackup?: (input: {
      content: string;
      filePath: string;
    }) => Promise<FileBackupRef | undefined>;
    sessionId?: string;
  },
): Promise<z.infer<typeof writeOutputSchema>> {
  const safePath = assertWritableWorkspacePath(pickPathInput(input), 'file', options?.sessionId);
  await ensureIgnoreRulesLoadedForPath(safePath);
  const stat = await fsp.stat(safePath).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    // `ENOTDIR` 表示路径中间某一级是**文件**，目标文件必然不存在——同样交给创建分支
    // 去报「父目录不合法」。留在这里冒泡的话，错误面板只能显示
    // `ENOTDIR: not a directory, stat '<完整目标路径>'`，既看不出是哪一级被文件占位，
    // 也没有任何可操作信息。
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }

    throw error;
  });

  if (stat) {
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${safePath}`);
    }

    return executeWorkspaceWriteFile(
      { path: safePath, content: input.content },
      {
        ...(options?.beforeWriteBackup ? { beforeWriteBackup: options.beforeWriteBackup } : {}),
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      },
    );
  }

  return executeWorkspaceCreateFile({ path: safePath, content: input.content }, options?.sessionId);
}

export async function executeWorkspaceCreateFile(
  input: z.infer<typeof workspaceCreateFileInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof workspaceCreateFileOutputSchema>> {
  const safePath = assertWritableWorkspacePath(input.path, 'file', sessionId);
  await ensureIgnoreRulesLoadedForPath(safePath);
  const parentPath = resolve(join(safePath, '..'));
  await ensureParentDirectoryForCreate(parentPath);

  const handle = await fsp.open(safePath, 'wx');
  try {
    await handle.writeFile(input.content, 'utf8');
  } finally {
    await handle.close();
  }

  lspManager.touchFile(safePath, true).catch((_e: unknown) => undefined);
  const diagnostics = await getPostWriteDiagnostics([safePath]);
  return {
    before: '',
    after: input.content,
    created: true,
    filediff: buildFileDiff({ file: safePath, before: '', after: input.content }),
    success: true,
    path: safePath,
    bytes: Buffer.byteLength(input.content, 'utf8'),
    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
  };
}

export async function executeWorkspaceCreateDirectory(
  input: z.infer<typeof workspaceCreateDirectoryInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof workspaceCreateDirectoryOutputSchema>> {
  const safePath = assertWritableWorkspacePath(input.path, 'directory', sessionId);
  await ensureIgnoreRulesLoadedForPath(safePath);
  const parentPath = resolve(join(safePath, '..'));
  await assertExistingParentDirectory(parentPath);

  await fsp.mkdir(safePath);
  return {
    success: true,
    path: safePath,
  };
}

export const workspaceCreateDirectoryTool: ToolDefinition<
  typeof workspaceCreateDirectoryInputSchema,
  typeof workspaceCreateDirectoryOutputSchema
> = {
  name: 'workspace_create_directory',
  description: '在工作区创建新目录（仅当父目录已存在）。',
  inputSchema: workspaceCreateDirectoryInputSchema,
  outputSchema: workspaceCreateDirectoryOutputSchema,
  timeout: 10000,
  execute: async (input) => executeWorkspaceCreateDirectory(input),
};

export const workspaceReviewRevertTool: ToolDefinition<
  typeof workspaceReviewRevertInputSchema,
  typeof workspaceReviewRevertOutputSchema
> = {
  name: 'workspace_review_revert',
  description: '在 review 集合内将某个变更文件回退到 HEAD。',
  inputSchema: workspaceReviewRevertInputSchema,
  outputSchema: workspaceReviewRevertOutputSchema,
  timeout: 10000,
  execute: async (input) => executeWorkspaceReviewRevert(input),
};

export async function executeWorkspaceReviewRevert(
  input: z.infer<typeof workspaceReviewRevertInputSchema>,
  sessionId?: string,
): Promise<z.infer<typeof workspaceReviewRevertOutputSchema>> {
  // 这是**写**工具（回退文件到 HEAD），必须走写语义断言：`assertSearchablePath`
  // 声明的是读语义，用它会让渠道路径权限按「读」判定（allowReadHome /
  // readablePathPrefixes 会错误地放行写操作）。它也是少数绕过 tool-sandbox
  // 第一道 FILE_TOOLS 闸的写工具，因此这里的标注就是唯一那道闸。
  const safePath = assertWritableWorkspacePath(input.path, 'directory', sessionId);
  await ensureIgnoreRulesLoadedForPath(safePath);
  await assertDirectory(safePath);
  const relativeFilePath = resolveWorkspaceReviewFilePath(safePath, input.filePath);
  const absoluteFilePath = join(safePath, relativeFilePath);
  // 与 review diff 同口径：精确访问单文件用 shouldProtect（跳过 .gitignore）。
  if (defaultIgnoreManager.shouldProtect(absoluteFilePath)) {
    throw new Error(formatAgentIgnoreDenial('file', absoluteFilePath));
  }

  await revertWorkspaceReviewPath(safePath, relativeFilePath);
  return {
    ok: true,
    path: safePath,
    filePath: relativeFilePath,
  };
}

export const WORKSPACE_TOOL_NAMES = [
  listTool.name,
  readTool.name,
  globTool.name,
  grepTool.name,
  workspaceReviewStatusTool.name,
  workspaceReviewDiffTool.name,
  writeTool.name,
  workspaceCreateDirectoryTool.name,
  workspaceReviewRevertTool.name,
] as const;
