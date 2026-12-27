/**
 * team-init-evidence · 项目证据采集与精简证据复用
 *
 * 负责工作目录的一级结构、二级子树、语言直方图、清单 / README / 记忆文档摘录采集，
 * 以及把证据压缩落库、再从 read-project-level1 的 step.result 还原证据供后续步骤复用
 * （避免 extract-project-memory / understand-architecture / scaffold-memory 重复全量扫描）。
 * 所有 IO 均 best-effort，并有遍历与体积护栏。
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const MAX_FILE_BYTES = 256 * 1024;

/** 证据落库体积护栏（step.result 会随 metadata 下发前端，控制总长度）。 */
const TEAM_INIT_EVIDENCE_VERSION = 1;
const MAX_MANIFEST_EXCERPT_CHARS = 800;
const MAX_MANIFEST_TOTAL_CHARS = 5000;
const MAX_README_EXCERPT_CHARS = 1200;
const MAX_MEMORY_DOC_EXCERPT_CHARS = 800;
const MAX_MEMORY_DOC_TOTAL_CHARS = 5000;
const MAX_MEMORY_DOCS = 12;

/** 记忆 / 约定 / 架构文档候选（extract-project-memory 与证据采集共用）。 */
export const MEMORY_DOC_CANDIDATES: Array<{ label: string; rel: string }> = [
  { label: 'AGENTS.md', rel: 'AGENTS.md' },
  { label: 'CLAUDE.md', rel: 'CLAUDE.md' },
  { label: '.cursorrules', rel: '.cursorrules' },
  { label: 'architecture.md', rel: 'architecture.md' },
  { label: 'ARCHITECTURE.md', rel: 'ARCHITECTURE.md' },
  { label: 'CONTRIBUTING.md', rel: 'CONTRIBUTING.md' },
  { label: 'CONVENTIONS.md', rel: 'CONVENTIONS.md' },
  { label: 'project-memory', rel: '.agentdocs/project-memory.md' },
  { label: 'lessons-learned', rel: '.agentdocs/lessons-learned.md' },
  { label: 'docs/architecture.md', rel: 'docs/architecture.md' },
  { label: 'docs/CONVENTIONS.md', rel: 'docs/CONVENTIONS.md' },
  { label: '.github/copilot-instructions.md', rel: '.github/copilot-instructions.md' },
];

export async function readWorkspaceFileSafe(
  workingRoot: string,
  relativePath: string,
): Promise<string | null> {
  try {
    const full = path.join(workingRoot, relativePath);
    const stat = await fs.stat(full);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const content = (await fs.readFile(full, 'utf8')).trim();
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

/** 列出工作目录的一级目录与文件（剔除噪声 + 数量护栏）。 */
export async function readProjectLevel1(workingRoot: string): Promise<{
  directories: string[];
  files: string[];
}> {
  // `.gitignore` 不计入项目结构证据：init-git-repo 可能在后续步骤/会话中补写它，
  // 若纳入一级文件列表会让 quickFingerprint 漂移，导致工作区级复用被误判失效。
  const IGNORED = new Set(['.git', '.gitignore', 'node_modules', '.shadow-git', '.DS_Store']);
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = [];
  try {
    entries = await fs.readdir(workingRoot, { withFileTypes: true });
  } catch {
    return { directories: [], files: [] };
  }
  const directories: string[] = [];
  const files: string[] = [];
  for (const entry of entries) {
    if (IGNORED.has(entry.name)) continue;
    if (entry.isDirectory()) {
      directories.push(entry.name);
    } else if (entry.isFile()) {
      files.push(entry.name);
    }
    if (directories.length + files.length >= 200) break;
  }
  directories.sort();
  files.sort();
  return { directories, files };
}

/** 遍历时忽略的目录（噪声 / 体积大 / 与项目意图无关）。 */
const EVIDENCE_IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.shadow-git',
  '.DS_Store',
  '.next',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
]);

/**
 * 关键标识 / 配置文件清单——读到即作为「技术栈硬证据」喂给 AI，
 * 远比靠目录名猜测可靠。顺序无所谓，存在才读。
 */
const MANIFEST_CANDIDATES: Array<{ label: string; rel: string; maxChars: number }> = [
  { label: 'package.json', rel: 'package.json', maxChars: 2000 },
  { label: 'bun.lock', rel: 'bun.lock', maxChars: 600 },
  { label: 'pnpm-workspace.yaml', rel: 'pnpm-workspace.yaml', maxChars: 600 },
  { label: 'tsconfig.json', rel: 'tsconfig.json', maxChars: 800 },
  { label: 'pyproject.toml', rel: 'pyproject.toml', maxChars: 1500 },
  { label: 'requirements.txt', rel: 'requirements.txt', maxChars: 1200 },
  { label: 'setup.py', rel: 'setup.py', maxChars: 1000 },
  { label: 'go.mod', rel: 'go.mod', maxChars: 1000 },
  { label: 'Cargo.toml', rel: 'Cargo.toml', maxChars: 1200 },
  { label: 'pom.xml', rel: 'pom.xml', maxChars: 1500 },
  { label: 'build.gradle', rel: 'build.gradle', maxChars: 1200 },
  { label: 'build.gradle.kts', rel: 'build.gradle.kts', maxChars: 1200 },
  { label: 'composer.json', rel: 'composer.json', maxChars: 1200 },
  { label: 'Gemfile', rel: 'Gemfile', maxChars: 1000 },
  { label: 'docker-compose.yml', rel: 'docker-compose.yml', maxChars: 1500 },
  { label: 'Dockerfile', rel: 'Dockerfile', maxChars: 1000 },
  { label: 'Makefile', rel: 'Makefile', maxChars: 1000 },
];

const README_CANDIDATES = ['README.md', 'README.rst', 'README.txt', 'README'];

export interface ProjectEvidence {
  directories: string[];
  files: string[];
  /** 深度 2：每个顶层目录的直接子项（截断），让 AI 看到真实层次。 */
  subtree: Array<{ dir: string; children: string[] }>;
  /** 文件扩展名直方图（top N），用于推断主力语言。 */
  languageHistogram: Array<{ ext: string; count: number }>;
  /** 命中的清单 / 配置文件（含摘录）——技术栈硬证据。 */
  manifests: Array<{ label: string; excerpt: string }>;
  /** README 摘录。 */
  readme: string | null;
  /** 记忆 / 约定文档摘录（供 extract-project-memory 复用，避免重复读盘）。 */
  memoryDocs: Array<{ label: string; chars: number; excerpt: string }>;
  /** 实际遍历到的文件总数（护栏内）。 */
  totalFilesScanned: number;
  /**
   * 轻量目录指纹（顶层条目 + 清单 / README / 记忆文档的 size+mtime + 顶层目录 mtime），
   * 用于工作区级复用前的失效校验：指纹变化即视为项目已变更，不复用旧产物。
   */
  quickFingerprint: string;
}

/** 列出某目录的直接子项名（目录加 `/` 后缀），剔除噪声 + 数量护栏。 */
async function listImmediateChildren(dir: string, limit: number): Promise<string[]> {
  let entries: Array<{ name: string; isDirectory: () => boolean }> = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (EVIDENCE_IGNORED_DIRS.has(entry.name)) continue;
    out.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
    if (out.length >= limit) break;
  }
  out.sort();
  return out;
}

/**
 * 有界递归统计文件扩展名直方图（推断主力语言）。
 * 深度 / 文件数都有护栏，避免在大仓库里跑飞。
 */
async function buildLanguageHistogram(
  root: string,
  maxFiles: number,
  maxDepth: number,
): Promise<{ histogram: Array<{ ext: string; count: number }>; totalFilesScanned: number }> {
  const counts = new Map<string, number>();
  let scanned = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0 && scanned < maxFiles) {
    const current = queue.shift();
    if (!current) break;
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = [];
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (EVIDENCE_IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isFile()) {
        scanned += 1;
        const dot = entry.name.lastIndexOf('.');
        const ext = dot > 0 ? entry.name.slice(dot).toLowerCase() : '(无扩展名)';
        counts.set(ext, (counts.get(ext) ?? 0) + 1);
        if (scanned >= maxFiles) break;
      } else if (entry.isDirectory() && current.depth < maxDepth) {
        queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
      }
    }
  }
  const histogram = Array.from(counts.entries())
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);
  return { histogram, totalFilesScanned: scanned };
}

async function statFileSignature(safeRoot: string, relativePath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(path.join(safeRoot, relativePath));
    if (!stat.isFile()) return null;
    return `${relativePath}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

async function buildProjectQuickFingerprint(
  safeRoot: string,
  level1: { directories: string[]; files: string[] },
): Promise<string> {
  const parts: string[] = [`d=${level1.directories.join(',')}`, `f=${level1.files.join(',')}`];
  const candidatePaths = Array.from(
    new Set([
      ...MANIFEST_CANDIDATES.map((candidate) => candidate.rel),
      ...README_CANDIDATES,
      ...MEMORY_DOC_CANDIDATES.map((candidate) => candidate.rel),
    ]),
  );
  for (const rel of candidatePaths) {
    const signature = await statFileSignature(safeRoot, rel);
    if (signature) parts.push(signature);
  }
  for (const dir of level1.directories) {
    try {
      const stat = await fs.stat(path.join(safeRoot, dir));
      if (stat.isDirectory()) parts.push(`dir:${dir}:${Math.trunc(stat.mtimeMs)}`);
    } catch {
      // 顶层条目在扫描后消失：忽略，由后续指纹比对自然失效。
    }
  }
  return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

/** 轻量目录指纹入口：供工作区级复用前校验项目是否已变更（不做 4000 文件全量遍历）。 */
export async function computeProjectQuickFingerprint(safeRoot: string): Promise<string> {
  const level1 = await readProjectLevel1(safeRoot);
  return buildProjectQuickFingerprint(safeRoot, level1);
}

/**
 * 采集项目「深度证据」：一级结构 + 深度 2 子树 + 语言直方图 + 清单/配置摘录 + README。
 *
 * 这是改造的核心——把「靠目录名猜」升级为「拿着真实技术栈证据分析」。所有 IO 都
 * best-effort（失败跳过），并有遍历护栏，保证不在大仓库里失控。
 */
export async function collectProjectEvidence(safeRoot: string): Promise<ProjectEvidence> {
  const level1 = await readProjectLevel1(safeRoot);

  // 深度 2 子树：只对前若干个顶层目录展开，避免过长。
  const subtree: Array<{ dir: string; children: string[] }> = [];
  for (const dir of level1.directories.slice(0, 12)) {
    const children = await listImmediateChildren(path.join(safeRoot, dir), 25);
    if (children.length > 0) subtree.push({ dir, children });
  }

  const { histogram, totalFilesScanned } = await buildLanguageHistogram(safeRoot, 4000, 4);

  const manifests: Array<{ label: string; excerpt: string }> = [];
  for (const candidate of MANIFEST_CANDIDATES) {
    const content = await readWorkspaceFileSafe(safeRoot, candidate.rel);
    if (content) {
      manifests.push({ label: candidate.label, excerpt: content.slice(0, candidate.maxChars) });
    }
  }

  let readme: string | null = null;
  for (const rel of README_CANDIDATES) {
    const content = await readWorkspaceFileSafe(safeRoot, rel);
    if (content) {
      readme = content.slice(0, 2500);
      break;
    }
  }

  // 记忆 / 约定文档：只读小文件 + 体积护栏，供后续 extract-project-memory 复用。
  const memoryDocs: ProjectEvidence['memoryDocs'] = [];
  let memoryBudget = MAX_MEMORY_DOC_TOTAL_CHARS;
  for (const candidate of MEMORY_DOC_CANDIDATES) {
    if (memoryDocs.length >= MAX_MEMORY_DOCS || memoryBudget <= 0) break;
    const content = await readWorkspaceFileSafe(safeRoot, candidate.rel);
    if (!content) continue;
    const excerpt = content.slice(0, Math.min(MAX_MEMORY_DOC_EXCERPT_CHARS, memoryBudget));
    memoryBudget -= excerpt.length;
    memoryDocs.push({ label: candidate.label, chars: content.length, excerpt });
  }

  const quickFingerprint = await buildProjectQuickFingerprint(safeRoot, level1);

  return {
    directories: level1.directories,
    files: level1.files,
    subtree,
    languageHistogram: histogram,
    manifests,
    readme,
    memoryDocs,
    totalFilesScanned,
    quickFingerprint,
  };
}

/** 把证据压成紧凑的 prompt 文本块（控制长度，避免超 token）。 */
export function formatEvidenceForPrompt(evidence: ProjectEvidence): string {
  const parts: string[] = [];
  parts.push(`顶层目录：${evidence.directories.join(', ') || '（无）'}`);
  parts.push(`顶层文件：${evidence.files.slice(0, 40).join(', ') || '（无）'}`);
  if (evidence.subtree.length > 0) {
    parts.push(
      `二级结构：\n${evidence.subtree
        .map((node) => `  ${node.dir}/ → ${node.children.join(', ')}`)
        .join('\n')}`,
    );
  }
  if (evidence.languageHistogram.length > 0) {
    parts.push(
      `文件类型分布（${evidence.totalFilesScanned} 个文件）：${evidence.languageHistogram
        .map((h) => `${h.ext}×${h.count}`)
        .join(', ')}`,
    );
  }
  if (evidence.manifests.length > 0) {
    parts.push(
      `配置 / 清单文件：\n${evidence.manifests
        .map((m) => `### ${m.label}\n${m.excerpt}`)
        .join('\n\n')}`,
    );
  }
  if (evidence.readme) {
    parts.push(`README 摘录：\n${evidence.readme}`);
  }
  return parts.join('\n\n');
}

// ─── 证据落库 / 复用 ────────────────────────────────────────────────────────

export function compactManifestsForResult(
  manifests: Array<{ label: string; excerpt: string }>,
): Array<{ label: string; excerpt: string }> {
  const out: Array<{ label: string; excerpt: string }> = [];
  let budget = MAX_MANIFEST_TOTAL_CHARS;
  for (const manifest of manifests) {
    if (budget <= 0) break;
    const excerpt = manifest.excerpt.slice(0, Math.min(MAX_MANIFEST_EXCERPT_CHARS, budget));
    budget -= excerpt.length;
    out.push({ label: manifest.label, excerpt });
  }
  return out;
}

export function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === 'string');
}

function parseEvidenceSubtree(value: unknown): ProjectEvidence['subtree'] {
  if (!Array.isArray(value)) return [];
  const out: ProjectEvidence['subtree'] = [];
  for (const node of value) {
    if (!node || typeof node !== 'object') continue;
    const record = node as Record<string, unknown>;
    const dir = record['dir'];
    const children = parseStringArray(record['children']);
    if (typeof dir === 'string' && children) out.push({ dir, children });
  }
  return out;
}

function parseEvidenceHistogram(value: unknown): ProjectEvidence['languageHistogram'] {
  if (!Array.isArray(value)) return [];
  const out: ProjectEvidence['languageHistogram'] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const ext = record['ext'];
    const count = record['count'];
    if (typeof ext === 'string' && typeof count === 'number') out.push({ ext, count });
  }
  return out;
}

function parseEvidenceManifests(value: unknown): Array<{ label: string; excerpt: string }> | null {
  if (!Array.isArray(value)) return null;
  const out: Array<{ label: string; excerpt: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const label = record['label'];
    const excerpt = record['excerpt'];
    if (typeof label === 'string' && typeof excerpt === 'string') {
      out.push({ label, excerpt });
    }
  }
  return out;
}

export function parseMemoryDocs(
  value: unknown,
): Array<{ label: string; chars: number; excerpt: string }> | null {
  if (!Array.isArray(value)) return null;
  const out: Array<{ label: string; chars: number; excerpt: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const label = record['label'];
    const excerpt = record['excerpt'];
    const chars = record['chars'];
    if (typeof label === 'string' && typeof excerpt === 'string') {
      out.push({ label, chars: typeof chars === 'number' ? chars : excerpt.length, excerpt });
    }
  }
  return out;
}

/**
 * 从 read-project-level1 的 result 还原 ProjectEvidence，供后续步骤复用而无需
 * 重新遍历工作目录（walk 最多 4000 文件）。缺少证据字段（旧版本结果）返回 null。
 */
export function evidenceFromLevel1Result(
  result: Record<string, unknown> | null,
): ProjectEvidence | null {
  if (!result) return null;
  const directories = parseStringArray(result['directories']);
  const files = parseStringArray(result['files']);
  const manifests = parseEvidenceManifests(result['manifests']);
  if (!directories || !files || !manifests) return null;
  return {
    directories,
    files,
    subtree: parseEvidenceSubtree(result['subtree']),
    languageHistogram: parseEvidenceHistogram(result['languageHistogram']),
    manifests,
    readme: typeof result['readme'] === 'string' ? result['readme'] : null,
    memoryDocs: parseMemoryDocs(result['memorySources']) ?? [],
    totalFilesScanned:
      typeof result['totalFilesScanned'] === 'number' ? result['totalFilesScanned'] : 0,
    quickFingerprint:
      typeof result['quickFingerprint'] === 'string' ? result['quickFingerprint'] : '',
  };
}

export { TEAM_INIT_EVIDENCE_VERSION, MAX_README_EXCERPT_CHARS };
