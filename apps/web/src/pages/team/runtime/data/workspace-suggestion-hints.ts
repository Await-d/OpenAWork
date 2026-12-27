/**
 * 基于真实工作区内容推导空闲态输入建议（纯函数）。
 *
 * 输入是工作区根目录的浅层文件树（depth=1）与可选的 package.json 文本；
 * 输出最多 3 条「短标签 + 可直接填入 composer 的完整指令」。
 * 不发起任何请求，网络取数由 `hooks/use-team-workspace-suggestions.ts` 负责。
 */

import type { FileTreeNode } from '@openAwork/web-client';

export interface WorkspaceSuggestionHint {
  readonly label: string;
  readonly text: string;
}

export interface WorkspaceSuggestionSource {
  readonly entries: readonly Pick<FileTreeNode, 'name' | 'type'>[];
  readonly workspaceLabel?: string | null;
  readonly workspacePath?: string | null;
  readonly packageJsonText?: string | null;
}

export interface PackageJsonSummary {
  readonly name: string | null;
  readonly scripts: Readonly<Record<string, string>>;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
}

const MAX_HINTS = 3;

/** 源码 / 工程目录候选（按展示优先级排序）。 */
const SOURCE_DIR_NAMES = [
  'src',
  'app',
  'apps',
  'packages',
  'services',
  'components',
  'pages',
  'lib',
  'modules',
  'cli',
] as const;

const TEST_DIR_NAMES = ['tests', 'test', '__tests__', 'spec', 'e2e'] as const;
const README_NAMES = ['README.md', 'README.mdx', 'README', 'readme.md', 'Readme.md'] as const;
const PYTHON_MARKERS = ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile'] as const;
const JAVA_MARKERS = ['pom.xml', 'build.gradle', 'build.gradle.kts'] as const;

const PREFERRED_SCRIPT_ORDER = ['dev', 'build', 'test', 'lint', 'typecheck'] as const;

function readStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      result[key] = entry.trim();
    }
  }
  return result;
}

/** 宽松解析 package.json；非法 JSON / 非对象 / 空文本一律返回 null。 */
export function parsePackageJsonSummary(
  text: string | null | undefined,
): PackageJsonSummary | null {
  if (!text || text.trim().length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const rawName = record['name'];
    const name = typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : null;
    return {
      name,
      scripts: readStringRecord(record['scripts']),
      dependencies: readStringRecord(record['dependencies']),
      devDependencies: readStringRecord(record['devDependencies']),
    };
  } catch {
    return null;
  }
}

function basename(path: string | null | undefined): string | null {
  if (!path) return null;
  const normalized = path.replace(/[\\/]+$/, '');
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  const name = index >= 0 ? normalized.slice(index + 1) : normalized;
  return name.trim().length > 0 ? name.trim() : null;
}

function resolveProjectName(
  source: WorkspaceSuggestionSource,
  packageJson: PackageJsonSummary | null,
): string {
  if (packageJson?.name) return packageJson.name;
  const label = source.workspaceLabel?.trim();
  if (label) return label;
  return basename(source.workspacePath) ?? '当前项目';
}

function detectPackageManager(fileNames: ReadonlySet<string>): string {
  if (fileNames.has('bun.lock') || fileNames.has('bun.lockb')) return 'bun';
  if (fileNames.has('pnpm-lock.yaml')) return 'pnpm';
  if (fileNames.has('yarn.lock')) return 'yarn';
  if (fileNames.has('package-lock.json')) return 'npm';
  return 'npm';
}

function formatScriptCommand(packageManager: string, scriptKey: string): string {
  return `${packageManager} run ${scriptKey}`;
}

function resolveTestScript(
  scripts: Readonly<Record<string, string>>,
): { key: string; value: string } | null {
  const keys = ['test', 'test:unit', 'test:ci', 'test:run'];
  for (const key of keys) {
    const value = scripts[key];
    if (!value || value.trim().length === 0) continue;
    // npm init 默认生成的占位脚本不是真实测试入口，不能据此推荐「运行测试」。
    if (/no test specified/i.test(value)) continue;
    return { key, value };
  }
  return null;
}

function detectTestRunner(
  deps: Readonly<Record<string, string>>,
  testScriptValue?: string | null,
): string | null {
  if (deps['vitest']) return 'Vitest';
  if (deps['jest']) return 'Jest';
  if (deps['@playwright/test'] || deps['playwright']) return 'Playwright';
  if (deps['cypress']) return 'Cypress';
  if (deps['mocha']) return 'Mocha';
  const lower = testScriptValue?.toLowerCase() ?? '';
  if (lower.includes('vitest')) return 'Vitest';
  if (lower.includes('jest')) return 'Jest';
  if (lower.includes('playwright')) return 'Playwright';
  if (lower.includes('cypress')) return 'Cypress';
  if (lower.includes('mocha')) return 'Mocha';
  return null;
}

function detectFramework(deps: Readonly<Record<string, string>>): string | null {
  if (deps['next']) return 'Next.js';
  if (deps['react']) return 'React';
  if (deps['nuxt']) return 'Nuxt';
  if (deps['vue']) return 'Vue';
  if (deps['svelte']) return 'Svelte';
  if (deps['@angular/core']) return 'Angular';
  if (deps['fastify']) return 'Fastify';
  if (deps['express']) return 'Express';
  if (deps['koa']) return 'Koa';
  if (deps['vite']) return 'Vite';
  return null;
}

function pickScriptKeys(scripts: Readonly<Record<string, string>>): string[] {
  const keys = Object.keys(scripts).filter((key) => {
    const value = scripts[key];
    return Boolean(value) && !/no test specified/i.test(value ?? '');
  });
  const ordered: string[] = [];
  for (const key of PREFERRED_SCRIPT_ORDER) {
    if (keys.includes(key)) ordered.push(key);
  }
  for (const key of keys) {
    if (!ordered.includes(key)) ordered.push(key);
  }
  return ordered.slice(0, 3);
}

function buildEmptyWorkspaceHints(pushHint: (label: string, text: string) => void): void {
  pushHint('规划项目', '帮我规划当前工作区的项目结构和技术栈');
  pushHint('初始化项目', '基于当前工作目录初始化一个可运行的项目骨架');
  pushHint('梳理现状', '先阅读当前工作区现状，给出下一步开发建议');
}

export function buildWorkspaceSuggestionHints(
  source: WorkspaceSuggestionSource,
): WorkspaceSuggestionHint[] {
  const hints: WorkspaceSuggestionHint[] = [];
  const pushHint = (label: string, text: string) => {
    const normalized = text.trim();
    if (normalized.length === 0) return;
    if (hints.some((hint) => hint.text === normalized)) return;
    if (hints.length >= MAX_HINTS) return;
    hints.push({ label, text: normalized });
  };

  const entries = source.entries ?? [];
  if (entries.length === 0) {
    buildEmptyWorkspaceHints(pushHint);
    return hints;
  }

  const fileNames = new Set(entries.map((entry) => entry.name));
  const dirNames = entries.filter((entry) => entry.type === 'directory').map((entry) => entry.name);
  const packageJson = parsePackageJsonSummary(source.packageJsonText);
  const projectName = resolveProjectName(source, packageJson);
  const deps: Record<string, string> = {
    ...(packageJson?.dependencies ?? {}),
    ...(packageJson?.devDependencies ?? {}),
  };
  const packageManager = detectPackageManager(fileNames);
  const hasTestDir = dirNames.some((name) => (TEST_DIR_NAMES as readonly string[]).includes(name));
  const sourceDirs = SOURCE_DIR_NAMES.filter((name) => dirNames.includes(name));
  const readmeName =
    entries.find(
      (entry) => entry.type === 'file' && (README_NAMES as readonly string[]).includes(entry.name),
    )?.name ?? null;
  const hasDocsDir = dirNames.includes('docs');
  const isPython = PYTHON_MARKERS.some((marker) => fileNames.has(marker));
  const isGo = fileNames.has('go.mod');
  const isRust = fileNames.has('Cargo.toml');
  const isJava = JAVA_MARKERS.some((marker) => fileNames.has(marker));

  // 1) 测试建议：优先引用真实的 test 脚本 / 测试框架 / 包管理器。
  if (packageJson) {
    const testScript = resolveTestScript(packageJson.scripts);
    const runner = detectTestRunner(deps, testScript?.value);
    if (testScript && runner) {
      pushHint(
        '补充测试',
        `为 ${projectName} 补充 ${runner} 单元测试，并运行 ${formatScriptCommand(packageManager, testScript.key)} 验证`,
      );
    } else if (testScript) {
      pushHint(
        '运行测试',
        `运行 ${projectName} 的 ${formatScriptCommand(packageManager, testScript.key)} 并修复失败用例`,
      );
    } else if (runner) {
      pushHint('接入测试', `为 ${projectName} 配置 ${runner} 测试脚本并补充首批单元测试`);
    } else {
      pushHint('补充测试', `为 ${projectName} 补充单元测试，并接入现有脚本`);
    }
  } else if (isPython) {
    pushHint(
      '补充测试',
      hasTestDir
        ? `梳理 ${projectName} 的测试目录并补充缺失的 Python 单元测试`
        : `为 ${projectName} 补充 Python 单元测试（pytest）并运行`,
    );
  } else if (isGo) {
    pushHint('补充测试', `为 ${projectName} 补充 Go 单元测试并运行 go test ./...`);
  } else if (isRust) {
    pushHint('补充测试', `为 ${projectName} 补充 Rust 单元测试并运行 cargo test`);
  } else if (isJava) {
    pushHint('补充测试', `为 ${projectName} 补充单元测试并运行构建工具测试命令`);
  } else {
    pushHint('补充测试', `阅读 ${projectName} 的主要源码并补充基础单元测试`);
  }

  // 2) 结构建议：引用真实识别出的框架与目录名。
  const framework = detectFramework(deps);
  if (framework && sourceDirs.length > 0) {
    pushHint(
      '梳理结构',
      `梳理 ${projectName} 的 ${framework} 项目结构（${sourceDirs.slice(0, 3).join('、')}），找出可以重构的模块`,
    );
  } else if (framework) {
    pushHint('梳理结构', `梳理 ${projectName} 的 ${framework} 项目结构，找出可以重构的模块`);
  } else if (sourceDirs.length > 0) {
    pushHint(
      '梳理结构',
      `梳理 ${projectName} 的 ${sourceDirs.slice(0, 3).join('、')} 目录结构，找出可以重构的模块`,
    );
  } else if (dirNames.length > 0) {
    pushHint(
      '梳理结构',
      `梳理 ${projectName} 的 ${dirNames.slice(0, 3).join('、')} 目录结构，给出改进建议`,
    );
  } else {
    const filePreview = entries
      .filter((entry) => entry.type === 'file')
      .slice(0, 3)
      .map((entry) => entry.name);
    pushHint(
      '梳理现状',
      filePreview.length > 0
        ? `阅读 ${projectName} 的 ${filePreview.join('、')} 并总结项目现状`
        : `阅读 ${projectName} 并总结项目现状`,
    );
  }

  // 3) 文档 / 脚本建议：优先引用真实的 README / docs，其次 package.json 的真实脚本。
  const scriptKeys = packageJson ? pickScriptKeys(packageJson.scripts) : [];
  if (readmeName) {
    pushHint('完善文档', `阅读 ${readmeName}，整理 ${projectName} 的快速上手步骤与文档缺口`);
  } else if (scriptKeys.length > 0) {
    pushHint(
      '梳理脚本',
      `梳理 ${projectName} 的 ${scriptKeys.join(' / ')} 脚本与依赖，给出优化建议`,
    );
  } else if (hasDocsDir) {
    pushHint('检查文档', `梳理 ${projectName} 的 docs 目录，检查文档覆盖度并列出缺口`);
  } else if (packageJson && Object.keys(deps).length > 0) {
    pushHint('依赖体检', `检查 ${projectName} 的依赖清单，找出可升级或冗余的包`);
  } else if (packageJson) {
    pushHint('完善配置', `完善 ${projectName} 的 package.json 与项目说明`);
  } else {
    pushHint('补充文档', `为 ${projectName} 补充 README，说明启动方式与目录结构`);
  }

  return hints;
}
