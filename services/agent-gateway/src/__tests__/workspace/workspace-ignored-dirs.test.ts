import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_CORE_IGNORED_DIRS,
  WORKSPACE_SEARCH_IGNORED_DIRS,
  WORKSPACE_TREE_IGNORED_DIRS,
} from '../../workspace/workspace-ignored-dirs.js';
import { IGNORED_NAMES } from '../../tools/workspace-tools.js';

const LEGACY_TOOL_DENYLIST = [
  'node_modules',
  '.git',
  'dist',
  '.next',
  '__pycache__',
  '.DS_Store',
  '.vs',
  '.idea',
  '.omo',
  '.venv',
  'target',
  'coverage',
] as const;

/** 索引 / 检索剪「依赖库 + VCS 元数据」。 */
const SEARCH_IGNORED = [
  'node_modules',
  '.pnpm-store',
  '.yarn',
  '.venv',
  'venv',
  '__pycache__',
  '.git',
  '.hg',
  '.svn',
  '.DS_Store',
] as const;

/**
 * 文件树**必须**可见的目录。
 *
 * 判据：树的浏览是逐层按需展开的，除 `node_modules`（数十万第三方依赖文件）外，
 * 没有任何目录「必然没有信息量」。用户在自己的工作台里看不到 `.git` / `deploy`
 * 只会当成缺陷——历史上这些目录曾因 `.gitignore` 参与树判定而整片消失。
 */
const TREE_MUST_STAY_VISIBLE = [
  // VCS 元数据（曾因内置 `**/.git/**` 与 `.gitignore` 双双命中而不可见）
  '.git',
  '.hg',
  '.svn',
  // 构建产物 / 缓存
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  // 工具状态 / IDE 配置
  '.vscode',
  '.idea',
  '.vs',
  '.husky',
  '.codegraph',
  '.claude',
  '.omo',
  '.builds',
  '.openAwork',
  '.codebuddy',
  '.agentdocs',
  // 本地数据 / 临时目录（`.gitignore` 里通常有 `temp/`、`deploy/`）
  'temp',
  'deploy',
  // 依赖缓存与虚拟环境（索引 / 搜索仍剪，但树里可见）
  '.pnpm-store',
  '.yarn',
  '.venv',
  'venv',
  '__pycache__',
] as const;

describe('workspace 忽略目录集合', () => {
  it('核心集合与 agent 工具遍历的历史 denylist 完全一致（不得放宽或收紧）', () => {
    expect([...WORKSPACE_CORE_IGNORED_DIRS].sort()).toEqual([...LEGACY_TOOL_DENYLIST].sort());
    expect(IGNORED_NAMES).toBe(WORKSPACE_CORE_IGNORED_DIRS);
  });

  it('文件树只剪 node_modules 一个', () => {
    expect([...WORKSPACE_TREE_IGNORED_DIRS]).toEqual(['node_modules']);
  });

  it('文件树不剪除 node_modules 之外的任何目录', () => {
    for (const name of TREE_MUST_STAY_VISIBLE) {
      expect(WORKSPACE_TREE_IGNORED_DIRS.has(name), name).toBe(false);
    }
  });

  it('索引 / 检索集合剪依赖库与 VCS 元数据', () => {
    expect([...WORKSPACE_SEARCH_IGNORED_DIRS].sort()).toEqual([...SEARCH_IGNORED].sort());
  });

  it('索引 / 检索不硬编码构建产物 / 工具状态 / IDE 配置', () => {
    for (const name of TREE_MUST_STAY_VISIBLE) {
      if (name === '.git' || name === '.hg' || name === '.svn') continue;
      if (name === '.pnpm-store' || name === '.yarn') continue;
      if (name === '.venv' || name === 'venv' || name === '__pycache__') continue;
      expect(WORKSPACE_SEARCH_IGNORED_DIRS.has(name), name).toBe(false);
    }
  });

  it('索引集合是树集合的超集，且多剪的只有 VCS 元数据与依赖缓存', () => {
    for (const name of WORKSPACE_TREE_IGNORED_DIRS) {
      expect(WORKSPACE_SEARCH_IGNORED_DIRS.has(name), name).toBe(true);
    }
    const extra = [...WORKSPACE_SEARCH_IGNORED_DIRS].filter(
      (name) => !WORKSPACE_TREE_IGNORED_DIRS.has(name),
    );
    expect(extra.sort()).toEqual(
      [
        '.git',
        '.hg',
        '.svn',
        '.DS_Store',
        '.pnpm-store',
        '.yarn',
        '.venv',
        'venv',
        '__pycache__',
      ].sort(),
    );
  });

  it('索引剪 .git 而树不剪：两种遍历方式对目录规模的敏感度不同', () => {
    expect(WORKSPACE_TREE_IGNORED_DIRS.has('.git')).toBe(false);
    expect(WORKSPACE_SEARCH_IGNORED_DIRS.has('.git')).toBe(true);
  });

  it('三个集合都不含 .agentdocs（其工作流文档可被提及与遍历）', () => {
    expect(WORKSPACE_CORE_IGNORED_DIRS.has('.agentdocs')).toBe(false);
    expect(WORKSPACE_TREE_IGNORED_DIRS.has('.agentdocs')).toBe(false);
    expect(WORKSPACE_SEARCH_IGNORED_DIRS.has('.agentdocs')).toBe(false);
  });
});
