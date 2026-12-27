import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { SkillInstaller } from '@openAwork/skill-registry';
import type { InstalledSkillRecord } from '@openAwork/skill-registry';
import type { SkillManifest } from '@openAwork/skill-types';
import { WORKSPACE_ROOTS } from '../infra/db.js';
import { validateWorkspacePath } from '../workspace/workspace-paths.js';
import { parseSkillMarkdown } from './system-skills.js';

export const LOCAL_WORKSPACE_SOURCE_ID = 'local-workspace';

const SKILL_MANIFEST_NAME = 'skill.yaml';
const SKILL_MARKDOWN_NAMES = ['SKILL.md', 'skill.md'];
const MAX_SCAN_DEPTH = 6;
const MAX_DISCOVERED_SKILLS = 200;
const IGNORED_DIRECTORY_NAMES = new Set([
  '.agentdocs',
  '.git',
  '.next',
  '.turbo',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
]);

export interface LocalDiscoveredSkill {
  id: string;
  name: string;
  displayName: string;
  version: string;
  description: string;
  category: 'other';
  sourceId: typeof LOCAL_WORKSPACE_SOURCE_ID;
  tags: string[];
  author?: string;
  verified: false;
  downloads: 0;
  dirPath: string;
  manifestPath: string;
  workspaceRelativePath: string;
  installed: boolean;
}

function createLocalSkillInstaller(): SkillInstaller {
  return new SkillInstaller({
    localFileReader: async (path) => readFile(path, 'utf8'),
  });
}

async function readInstalledSkillRecord(manifestPath: string): Promise<InstalledSkillRecord> {
  return createLocalSkillInstaller().installFromLocal(manifestPath, {
    sourceId: LOCAL_WORKSPACE_SOURCE_ID,
    allowUntrusted: true,
    skipSignatureVerification: true,
  });
}

/**
 * SKILL.md-only 目录的 manifest 构造（对齐 system-skills 的 frontmatter 语义）。
 *
 * 生态里 Agent Skills 以 `SKILL.md` 为准（Claude Code / Codex / ~/.agents/skills），
 * 并非所有本地技能都带 `skill.yaml`。这里复用 `parseSkillMarkdown`，让 `local:`
 * 安装链同时接受两种形态；id 固定为 `local-workspace:<name>`，避免把绝对路径
 * 编进 id 导致移动目录后失效。
 */
function buildLocalMarkdownManifest(
  dirPath: string,
  manifestPath: string,
  text: string,
): SkillManifest | null {
  const { frontmatter, body } = parseSkillMarkdown(text);
  const name = frontmatter.name?.trim() || basename(dirPath);
  if (!name) return null;

  return {
    apiVersion: 'agent-skill/v1',
    id: `${LOCAL_WORKSPACE_SOURCE_ID}:${name}`,
    name,
    displayName: name,
    version: frontmatter.version?.trim() || '1.0.0',
    description: frontmatter.description?.trim() || `Local workspace skill at ${dirPath}`,
    descriptionForModel: body || undefined,
    author: frontmatter.author?.trim() || undefined,
    license: frontmatter.license?.trim() || undefined,
    capabilities: ['local-workspace'],
    permissions: [],
    references: [{ path: manifestPath, loadAt: 'activation' }],
  };
}

async function findSkillMarkdownPath(dirPath: string): Promise<string | null> {
  for (const name of SKILL_MARKDOWN_NAMES) {
    const candidate = join(dirPath, name);
    const stat = await lstat(candidate).catch(() => null);
    if (stat?.isFile()) return candidate;
  }
  return null;
}

async function resolveWorkspaceRealPath(path: string): Promise<string | null> {
  const validatedPath = validateWorkspacePath(path);
  if (!validatedPath) {
    return null;
  }

  const realPath = await realpath(validatedPath).catch(() => validatedPath);
  return validateWorkspacePath(realPath);
}

async function scanWorkspaceRoot(
  rootPath: string,
  installedSkillIds: ReadonlySet<string>,
): Promise<LocalDiscoveredSkill[]> {
  const discovered: LocalDiscoveredSkill[] = [];
  const queue: Array<{ dirPath: string; depth: number }> = [{ dirPath: rootPath, depth: 0 }];

  while (queue.length > 0 && discovered.length < MAX_DISCOVERED_SKILLS) {
    const current = queue.shift();
    if (!current) continue;

    const entries = await readdir(current.dirPath, { withFileTypes: true }).catch(() => []);
    const manifestEntry = entries.find(
      (entry) => entry.isFile() && entry.name === SKILL_MANIFEST_NAME,
    );
    if (manifestEntry) {
      const manifestPath = join(current.dirPath, manifestEntry.name);
      const record = await readInstalledSkillRecord(manifestPath).catch(() => null);
      if (record) {
        const { manifest } = record;
        const workspaceRelativePath = relative(rootPath, current.dirPath) || '.';
        discovered.push({
          id: manifest.id,
          name: manifest.name,
          displayName: manifest.displayName,
          version: manifest.version,
          description: manifest.description,
          category: 'other',
          sourceId: LOCAL_WORKSPACE_SOURCE_ID,
          tags: manifest.capabilities,
          author: manifest.author,
          verified: false,
          downloads: 0,
          dirPath: current.dirPath,
          manifestPath,
          workspaceRelativePath,
          installed: installedSkillIds.has(manifest.id),
        });
      }
      continue;
    }

    if (current.depth >= MAX_SCAN_DEPTH) continue;
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        IGNORED_DIRECTORY_NAMES.has(entry.name)
      ) {
        continue;
      }
      queue.push({ dirPath: join(current.dirPath, entry.name), depth: current.depth + 1 });
    }
  }

  return discovered;
}

export async function discoverLocalSkills(
  installedSkillIds: ReadonlySet<string>,
): Promise<LocalDiscoveredSkill[]> {
  const roots = Array.from(new Set(WORKSPACE_ROOTS.map((root) => resolve(root))));
  const discoveredGroups = await Promise.all(
    roots.map(async (rootPath) => scanWorkspaceRoot(rootPath, installedSkillIds)),
  );
  return discoveredGroups.flat().sort((left, right) => left.dirPath.localeCompare(right.dirPath));
}

export async function installLocalSkillFromDir(dirPath: string): Promise<InstalledSkillRecord> {
  const resolvedDirPath = await resolveWorkspaceRealPath(dirPath);
  if (!resolvedDirPath) {
    throw new Error('Local skill path must stay within the configured workspace roots');
  }

  const manifestPath = join(resolvedDirPath, SKILL_MANIFEST_NAME);
  const manifestStat = await lstat(manifestPath).catch(() => null);
  if (manifestStat?.isFile()) {
    return readInstalledSkillRecord(manifestPath);
  }

  const markdownPath = await findSkillMarkdownPath(resolvedDirPath);
  if (!markdownPath) {
    throw new Error(`skill.yaml not found and no SKILL.md under ${resolvedDirPath}`);
  }
  const text = await readFile(markdownPath, 'utf8').catch(() => null);
  if (text === null) {
    throw new Error(`SKILL.md not readable under ${resolvedDirPath}`);
  }
  const manifest = buildLocalMarkdownManifest(resolvedDirPath, markdownPath, text);
  if (!manifest) {
    throw new Error(`SKILL.md missing required name under ${resolvedDirPath}`);
  }

  const now = Date.now();
  return {
    skillId: manifest.id,
    sourceId: LOCAL_WORKSPACE_SOURCE_ID,
    manifest,
    grantedPermissions: [],
    installedAt: now,
    updatedAt: now,
  };
}
