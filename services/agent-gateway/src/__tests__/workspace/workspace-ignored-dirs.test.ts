import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_CORE_IGNORED_DIRS,
  WORKSPACE_BROWSABLE_IGNORED_DIRS,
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

/** 索引只剪「依赖库 + VCS 元数据」。 */
const BROWSABLE_IGNORED = [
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
 * 索引**不得**硬编码的项目相关噪音：构建产物 / 缓存 / 工具状态 / IDE 配置。
 *
 * 判据：这些目录里可能存在用户想 `@` 引用的文件，是否可见应由各仓库自己的
 * `.gitignore` / `.agentignore` 表达，而不是由一份与具体项目无关的常量替用户决定。
 */
const FILE_INDEX_MUST_STAY_VISIBLE = [
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.nx',
  '.vscode',
  '.idea',
  '.vs',
  '.codegraph',
  '.claude',
  '.husky',
  '.sisyphus',
  '.omo',
  'temp',
] as const;

describe('workspace 忽略目录集合', () => {
  it('核心集合与 agent 工具遍历的历史 denylist 完全一致（不得放宽或收紧）', () => {
    expect([...WORKSPACE_CORE_IGNORED_DIRS].sort()).toEqual([...LEGACY_TOOL_DENYLIST].sort());
    expect(IGNORED_NAMES).toBe(WORKSPACE_CORE_IGNORED_DIRS);
  });

  it('浏览集合只剪依赖库与 VCS 元数据', () => {
    expect([...WORKSPACE_BROWSABLE_IGNORED_DIRS].sort()).toEqual([...BROWSABLE_IGNORED].sort());
  });

  it('浏览集合不硬编码构建产物 / 缓存 / 工具状态 / IDE 配置', () => {
    for (const name of FILE_INDEX_MUST_STAY_VISIBLE) {
      expect(WORKSPACE_BROWSABLE_IGNORED_DIRS.has(name), name).toBe(false);
    }
  });

  it('浏览集合与核心集合语义独立：core 的构建产物在浏览侧可见', () => {
    for (const name of ['dist', '.next', 'target', 'coverage']) {
      expect(WORKSPACE_CORE_IGNORED_DIRS.has(name), name).toBe(true);
      expect(WORKSPACE_BROWSABLE_IGNORED_DIRS.has(name), name).toBe(false);
    }
    for (const name of ['.hg', '.svn', '.pnpm-store', '.yarn']) {
      expect(WORKSPACE_BROWSABLE_IGNORED_DIRS.has(name), name).toBe(true);
      expect(WORKSPACE_CORE_IGNORED_DIRS.has(name), name).toBe(false);
    }
  });

  it('两个集合都不含 .agentdocs（其工作流文档可被提及与遍历）', () => {
    expect(WORKSPACE_CORE_IGNORED_DIRS.has('.agentdocs')).toBe(false);
    expect(WORKSPACE_BROWSABLE_IGNORED_DIRS.has('.agentdocs')).toBe(false);
  });
});
