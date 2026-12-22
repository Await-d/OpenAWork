/**
 * Worktree 共享依赖配置（WT-06）。
 *
 * 读取仓库根目录的 `.worktreeinclude`（只读配置，不执行任何命令）：
 * - 普通行：需要从源仓库复制到新 worktree 的相对路径或简单 glob（`*` / `**` / `?`）；
 * - `shared:<规则>`：在 worktree 中创建指向源仓库目录的符号链接（共享依赖，如
 *   `node_modules`；Windows 使用 junction）。
 *
 * 约束：
 * - 所有路径必须落在 repoRoot 内，拒绝绝对路径与 `..` 逃逸；
 * - 只复制普通文件 / 目录，跳过符号链接（避免把仓库外文件带进 worktree）；
 * - 不覆盖 worktree 中已存在的路径（导入外部 worktree 时属性可能已由 oaw 准备好）；
 * - 有数量 / 体积上限，超限返回 truncated 而不是无限复制。
 *
 * 当前由 WT-05 自动创建（`provisionWorktree`）在复制未提交改动后调用；导入外部 worktree 不会主动改写用户目录。
 */

import { promises as fsp } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isPathWithinRoot } from './workspace-paths.js';

export const WORKTREE_INCLUDE_FILE = '.worktreeinclude';
export const WORKTREE_INCLUDE_MAX_ENTRIES = 500;
export const WORKTREE_INCLUDE_MAX_COPY_FILES = 2000;
export const WORKTREE_INCLUDE_MAX_COPY_BYTES = 200 * 1024 * 1024;
export const WORKTREE_INCLUDE_MAX_WALK_ENTRIES = 20_000;

export interface WorktreeIncludeConfig {
  entries: string[];
  sharedDirs: string[];
  hasConfig: boolean;
}

export interface WorktreeIncludeMaterializeResult {
  copiedFiles: number;
  copiedBytes: number;
  linkedDirs: number;
  skipped: string[];
  truncated: boolean;
}

function createAbortError(): Error {
  const error = new Error('worktree include materialization aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function normalizeRelativeEntry(raw: string): string | null {
  const trimmed = raw.trim().replaceAll('\\', '/');
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('/')) return null;
  if (/^[A-Za-z]:\//.test(trimmed)) return null;
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.git')) return null;
  const cleaned = segments.filter((segment) => segment.length > 0 && segment !== '.');
  return cleaned.length > 0 ? cleaned.join('/') : null;
}

/** 解析 `.worktreeinclude` 文本；非法路径 / 空行 / 注释直接忽略。 */
export function parseWorktreeIncludeText(text: string): WorktreeIncludeConfig {
  const entries: string[] = [];
  const sharedDirs: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('shared:')) {
      const normalized = normalizeRelativeEntry(trimmed.slice('shared:'.length));
      if (normalized && !sharedDirs.includes(normalized)) {
        sharedDirs.push(normalized);
      }
      continue;
    }
    const normalized = normalizeRelativeEntry(trimmed);
    if (normalized && !entries.includes(normalized)) {
      entries.push(normalized);
    }
    if (entries.length >= WORKTREE_INCLUDE_MAX_ENTRIES) break;
  }
  return { entries, sharedDirs, hasConfig: true };
}

/** 读取仓库根 `.worktreeinclude`；不存在时返回空配置（不是错误）。 */
export async function readWorktreeIncludeConfig(repoRoot: string): Promise<WorktreeIncludeConfig> {
  try {
    const text = await fsp.readFile(join(repoRoot, WORKTREE_INCLUDE_FILE), 'utf8');
    return parseWorktreeIncludeText(text);
  } catch {
    return { entries: [], sharedDirs: [], hasConfig: false };
  }
}

function globToRegExp(pattern: string): RegExp {
  const segments = pattern.split('/');
  let source = '^';
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? '';
    const isLast = index === segments.length - 1;
    if (segment === '**') {
      source += isLast ? '.*' : '(?:[^/]+/)*';
      continue;
    }
    const escaped = segment
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replaceAll('*', '[^/]*')
      .replaceAll('?', '[^/]');
    source += escaped;
    if (!isLast) source += '/';
  }
  source += '$';
  return new RegExp(source);
}

function hasGlob(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

interface CandidateEntry {
  relativePath: string;
  absolutePath: string;
  kind: 'file' | 'directory';
}

async function collectCandidates(
  repoRoot: string,
  signal?: AbortSignal,
): Promise<{
  candidates: CandidateEntry[];
  truncated: boolean;
}> {
  const candidates: CandidateEntry[] = [];
  const queue: Array<{ absolutePath: string; relativePath: string }> = [
    { absolutePath: repoRoot, relativePath: '' },
  ];
  let head = 0;
  let visited = 0;
  let truncated = false;
  while (head < queue.length) {
    throwIfAborted(signal);
    if (visited >= WORKTREE_INCLUDE_MAX_WALK_ENTRIES) {
      truncated = true;
      break;
    }
    const current = queue[head];
    head += 1;
    if (!current) continue;
    let dirents;
    try {
      dirents = await fsp.readdir(current.absolutePath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      visited += 1;
      if (visited > WORKTREE_INCLUDE_MAX_WALK_ENTRIES) {
        truncated = true;
        break;
      }
      if (dirent.name === '.git' || dirent.isSymbolicLink()) continue;
      const childRelative = current.relativePath
        ? `${current.relativePath}/${dirent.name}`
        : dirent.name;
      const childAbsolute = join(current.absolutePath, dirent.name);
      if (dirent.isDirectory()) {
        candidates.push({
          relativePath: childRelative,
          absolutePath: childAbsolute,
          kind: 'directory',
        });
        queue.push({ absolutePath: childAbsolute, relativePath: childRelative });
      } else if (dirent.isFile()) {
        candidates.push({
          relativePath: childRelative,
          absolutePath: childAbsolute,
          kind: 'file',
        });
      }
    }
  }
  return { candidates, truncated };
}

async function copyRegularFile(
  source: string,
  destination: string,
  state: { copiedFiles: number; copiedBytes: number; truncated: boolean },
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (state.copiedFiles >= WORKTREE_INCLUDE_MAX_COPY_FILES) {
    state.truncated = true;
    return;
  }
  const sourceStat = await fsp.lstat(source);
  if (!sourceStat.isFile()) return;
  if (state.copiedBytes + sourceStat.size > WORKTREE_INCLUDE_MAX_COPY_BYTES) {
    state.truncated = true;
    return;
  }
  await fsp.mkdir(dirname(destination), { recursive: true });
  const exists = await fsp.lstat(destination).then(
    () => true,
    () => false,
  );
  if (exists) return;
  await fsp.copyFile(source, destination);
  state.copiedFiles += 1;
  state.copiedBytes += sourceStat.size;
}

async function copyDirectoryEntry(
  repoRoot: string,
  relativeDir: string,
  worktreeRoot: string,
  state: { copiedFiles: number; copiedBytes: number; truncated: boolean; skipped: string[] },
  signal?: AbortSignal,
): Promise<void> {
  const sourceRoot = resolve(repoRoot, relativeDir);
  if (!isPathWithinRoot(sourceRoot, repoRoot)) {
    state.skipped.push(relativeDir);
    return;
  }
  const queue: string[] = [''];
  let head = 0;
  while (head < queue.length) {
    throwIfAborted(signal);
    if (state.truncated) return;
    const relativeWithin = queue[head];
    head += 1;
    const sourceDir = relativeWithin ? join(sourceRoot, relativeWithin) : sourceRoot;
    let dirents;
    try {
      dirents = await fsp.readdir(sourceDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (dirent.name === '.git' || dirent.isSymbolicLink()) continue;
      const childRelative = relativeWithin ? `${relativeWithin}/${dirent.name}` : dirent.name;
      const sourceChild = join(sourceDir, dirent.name);
      const relativeToRepo = relative(repoRoot, sourceChild).replaceAll('\\', '/');
      const destChild = join(worktreeRoot, relativeToRepo);
      throwIfAborted(signal);
      if (dirent.isDirectory()) {
        queue.push(childRelative);
      } else if (dirent.isFile()) {
        await copyRegularFile(sourceChild, destChild, state, signal);
      }
    }
  }
}

/**
 * 把 `.worktreeinclude` 的复制项 / 共享目录链接落到指定 worktree。
 *
 * 目标已存在的路径一律跳过（不覆盖）。仅普通文件和目录；符号链接条目被忽略。
 */
export async function materializeWorktreeIncludes(input: {
  repoRoot: string;
  worktreeRoot: string;
  config?: WorktreeIncludeConfig;
  signal?: AbortSignal;
}): Promise<WorktreeIncludeMaterializeResult> {
  const signal = input.signal;
  throwIfAborted(signal);
  const repoRoot = await fsp.realpath(input.repoRoot);
  const worktreeRoot = await fsp.realpath(input.worktreeRoot);
  const config = input.config ?? (await readWorktreeIncludeConfig(repoRoot));
  const state = {
    copiedFiles: 0,
    copiedBytes: 0,
    linkedDirs: 0,
    skipped: [] as string[],
    truncated: false,
  };
  if (!config.hasConfig) {
    return state;
  }

  const globPatterns = config.entries.filter(hasGlob).map(globToRegExp);
  const literalEntries = config.entries.filter((entry) => !hasGlob(entry));
  const matchedByGlob = new Set<string>();

  if (globPatterns.length > 0) {
    const { candidates, truncated } = await collectCandidates(repoRoot, signal);
    if (truncated) state.truncated = true;
    for (const candidate of candidates) {
      throwIfAborted(signal);
      if (state.truncated) break;
      if (!globPatterns.some((pattern) => pattern.test(candidate.relativePath))) continue;
      matchedByGlob.add(candidate.relativePath);
      const destination = join(worktreeRoot, candidate.relativePath);
      if (!isPathWithinRoot(destination, worktreeRoot)) {
        state.skipped.push(candidate.relativePath);
        continue;
      }
      if (candidate.kind === 'file') {
        await copyRegularFile(candidate.absolutePath, destination, state, signal);
      }
    }
  }

  for (const entry of literalEntries) {
    throwIfAborted(signal);
    if (state.truncated) break;
    if (matchedByGlob.has(entry)) continue;
    const source = resolve(repoRoot, entry);
    if (!isPathWithinRoot(source, repoRoot)) {
      state.skipped.push(entry);
      continue;
    }
    const destination = join(worktreeRoot, entry);
    if (!isPathWithinRoot(destination, worktreeRoot)) {
      state.skipped.push(entry);
      continue;
    }
    let sourceStat;
    try {
      sourceStat = await fsp.lstat(source);
    } catch {
      state.skipped.push(entry);
      continue;
    }
    if (sourceStat.isSymbolicLink()) {
      state.skipped.push(entry);
      continue;
    }
    if (sourceStat.isFile()) {
      await copyRegularFile(source, destination, state, signal);
    } else if (sourceStat.isDirectory()) {
      await copyDirectoryEntry(repoRoot, entry, worktreeRoot, state, signal);
    }
  }

  for (const shared of config.sharedDirs) {
    throwIfAborted(signal);
    if (state.truncated) break;
    const source = resolve(repoRoot, shared);
    if (!isPathWithinRoot(source, repoRoot) || source === repoRoot) {
      state.skipped.push(shared);
      continue;
    }
    const destination = join(worktreeRoot, shared);
    if (!isPathWithinRoot(destination, worktreeRoot)) {
      state.skipped.push(shared);
      continue;
    }
    const sourceStat = await fsp.lstat(source).catch(() => null);
    if (!sourceStat || !sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
      state.skipped.push(shared);
      continue;
    }
    const destExists = await fsp.lstat(destination).then(
      () => true,
      () => false,
    );
    if (destExists) continue;
    await fsp.mkdir(dirname(destination), { recursive: true });
    try {
      await fsp.symlink(source, destination, process.platform === 'win32' ? 'junction' : 'dir');
      state.linkedDirs += 1;
    } catch {
      state.skipped.push(shared);
    }
  }

  return state;
}

export function isWorktreeIncludeAbsoluteEscape(entry: string): boolean {
  return isAbsolute(entry) || entry.split(/[\\/]+/).includes('..');
}
