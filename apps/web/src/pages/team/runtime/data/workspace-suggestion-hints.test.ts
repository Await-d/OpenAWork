import { describe, expect, it } from 'vitest';
import {
  buildWorkspaceSuggestionHints,
  parsePackageJsonSummary,
  type WorkspaceSuggestionSource,
} from './workspace-suggestion-hints.js';

function source(overrides: Partial<WorkspaceSuggestionSource> = {}): WorkspaceSuggestionSource {
  return {
    entries: [],
    workspaceLabel: null,
    workspacePath: '/repo/demo',
    packageJsonText: null,
    ...overrides,
  };
}

describe('parsePackageJsonSummary', () => {
  it('宽松解析 name / scripts / dependencies，过滤非字符串值', () => {
    const parsed = parsePackageJsonSummary(
      JSON.stringify({
        name: ' acme-web ',
        scripts: { dev: 'vite', broken: 1 },
        dependencies: { react: '^19.0.0' },
        devDependencies: { vitest: '^4.0.0' },
      }),
    );
    expect(parsed).toEqual({
      name: 'acme-web',
      scripts: { dev: 'vite' },
      dependencies: { react: '^19.0.0' },
      devDependencies: { vitest: '^4.0.0' },
    });
  });

  it('非法 JSON / 非对象 / 空文本返回 null', () => {
    expect(parsePackageJsonSummary('{ broken')).toBeNull();
    expect(parsePackageJsonSummary('[]')).toBeNull();
    expect(parsePackageJsonSummary('   ')).toBeNull();
    expect(parsePackageJsonSummary(null)).toBeNull();
  });
});

describe('buildWorkspaceSuggestionHints', () => {
  it('按真实 package.json / 目录 / README 生成三条建议', () => {
    const hints = buildWorkspaceSuggestionHints(
      source({
        entries: [
          { name: 'package.json', type: 'file' },
          { name: 'bun.lock', type: 'file' },
          { name: 'README.md', type: 'file' },
          { name: 'src', type: 'directory' },
          { name: 'apps', type: 'directory' },
        ],
        packageJsonText: JSON.stringify({
          name: 'acme-web',
          scripts: { dev: 'vite', build: 'vite build', test: 'vitest run' },
          dependencies: { react: '^19.0.0' },
          devDependencies: { vitest: '^4.0.0' },
        }),
      }),
    );

    expect(hints).toEqual([
      {
        label: '补充测试',
        text: '为 acme-web 补充 Vitest 单元测试，并运行 bun run test 验证',
      },
      {
        label: '梳理结构',
        text: '梳理 acme-web 的 React 项目结构（src、apps），找出可以重构的模块',
      },
      {
        label: '完善文档',
        text: '阅读 README.md，整理 acme-web 的快速上手步骤与文档缺口',
      },
    ]);
  });

  it('忽略 npm 默认占位 test 脚本，无 README 时退到真实 scripts 建议', () => {
    const hints = buildWorkspaceSuggestionHints(
      source({
        entries: [
          { name: 'package.json', type: 'file' },
          { name: 'pnpm-lock.yaml', type: 'file' },
          { name: 'src', type: 'directory' },
        ],
        packageJsonText: JSON.stringify({
          name: 'api',
          scripts: {
            dev: 'tsx watch src/index.ts',
            test: 'echo "Error: no test specified" && exit 1',
          },
          dependencies: { fastify: '^5.0.0' },
        }),
      }),
    );

    expect(hints.map((hint) => hint.label)).toEqual(['补充测试', '梳理结构', '梳理脚本']);
    expect(hints[0]?.text).toBe('为 api 补充单元测试，并接入现有脚本');
    expect(hints[1]?.text).toBe('梳理 api 的 Fastify 项目结构（src），找出可以重构的模块');
    expect(hints[2]?.text).toBe('梳理 api 的 dev 脚本与依赖，给出优化建议');
  });

  it('Python 工作区按 pyproject / tests 目录生成建议', () => {
    const hints = buildWorkspaceSuggestionHints(
      source({
        entries: [
          { name: 'pyproject.toml', type: 'file' },
          { name: 'README.md', type: 'file' },
          { name: 'src', type: 'directory' },
          { name: 'tests', type: 'directory' },
        ],
        workspaceLabel: 'py-service',
      }),
    );

    expect(hints).toEqual([
      {
        label: '补充测试',
        text: '梳理 py-service 的测试目录并补充缺失的 Python 单元测试',
      },
      {
        label: '梳理结构',
        text: '梳理 py-service 的 src 目录结构，找出可以重构的模块',
      },
      {
        label: '完善文档',
        text: '阅读 README.md，整理 py-service 的快速上手步骤与文档缺口',
      },
    ]);
  });

  it('空工作区给出通用起步建议', () => {
    const hints = buildWorkspaceSuggestionHints(source({ entries: [] }));
    expect(hints.map((hint) => hint.label)).toEqual(['规划项目', '初始化项目', '梳理现状']);
  });
});
